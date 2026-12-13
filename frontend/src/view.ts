import { centerEvent } from "./point-center-pick";
import { StationaryPicks, type PressPick } from "./stationary-picks";
import { nearestGroundLocation } from "./radius-center";
import { call, native } from "./bridge";
import type { SnapshotArgs, SnapshotModel, SnapshotRequestIntent, SnapshotApplication, SnapshotPublication } from "./view-snapshot";
import { measurementColor, type MeasurementStyle } from "./measurement-style";
import { captureCamera, restoreCamera } from "./cesium-camera-state";
import { applySceneAppearance, eventCircleOutline } from "./scene-appearance";
import { TOOLTIP_DELAY_MS } from "./tooltips";
import { cameraStabilizer } from "./camera-stability";
import { globeOverviewAngle, keepGlobeInView } from "./globe-framing";
import { idleSceneUpdates } from "./idle-scene-updates";
import { ResourceGovernor, resolutionFor, activeCadenceCost } from "./resource-governor";
import { fadeAmount, departureDuration, recentHistorySpan } from "./playback-window";
import { GisLayers } from "./gis";
import { version as cesiumVersion } from "cesium/package.json";
import {
  Viewer,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  CreditDisplay,
  SceneMode,
  MapMode2D,
  GeographicProjection,
  PointPrimitiveCollection,
  BillboardCollection,
  LabelCollection,
  PolylineCollection,
  PrimitiveCollection,
  Primitive,
  GeometryInstance,
  PolygonGeometry,
  PolygonHierarchy,
  PerInstanceColorAppearance,
  ColorGeometryInstanceAttribute,
  Material,
  MaterialAppearance,
  Rectangle,
  Ellipsoid,
  EllipsoidalOccluder,
  HeadingPitchRange,
  Transforms,
  Matrix3,
  Matrix4,
  Quaternion,
  BoundingSphere,
  ScreenSpaceEventType,
  CameraEventType,
  LabelStyle,
  HorizontalOrigin,
  VerticalOrigin,
  Math as CesiumMath,
  type PointPrimitive,
  type Billboard,
  type Polyline,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { CesiumResources, type TerrainTileSource } from "./cesium-resources";
import { DisplayLayer } from "./cesium-display-layer";
import {
  defaultDisplay,
  type DisplayOptions,
  type DisplayBin,
  type DisplayCell,
} from "./display-options";
import { orderedTrails, trailEdges } from "./display-math";
import { timeElevationFraction } from "./time-axis";
import { groundWindow, spaceTimePadding } from "./space-time-frame";
import { flatLineGeometry } from "./flat-lines";
import { flatLineVertexShader } from "./cesium-appearances";
import { ResidentPlayback } from "./resident-playback";
import { SpectateTrack, type TrackPoint } from "./spectate-track";
import { PlaybackClock } from "./playback-speed";
import {
  geodesicPositions,
  projectedFrustumBounds,
  createArcBudget,
  lineIntersectsBox,
  polygonIntersectsBox,
} from "./cesium-geometry";
import {
  entityColor,
  displayTime as time,
  type Point,
  type Terrain,
  type Raster,
  type Bounds,
  type SceneState,
  type GeometryFeature,
} from "./types";

/** Web Mercator utility retained for clients; the Cesium scene itself uses WGS84 geographic projection. */
export function mercator(lat: number, lon: number) {
  const limit = Math.max(-85.05112878, Math.min(85.05112878, lat));
  return new Cartesian2(
    (6378137 * lon * Math.PI) / 180,
    6378137 * Math.log(Math.tan(Math.PI / 4 + (limit * Math.PI) / 360)),
  );
}
export type CesiumCameraState = NonNullable<SceneState["cesium_camera"]>;
export type ViewNavigationState = NonNullable<
  SceneState["view_states"]
>[string];

type PickId =
  | { kind: "event" | "geometry"; id: string }
  | { kind: "cluster"; bin: DisplayBin }
  | { kind: "gis"; layer: string; id: string };
interface PointerOrbit {
  pivot: Cartesian3;
  offset: Cartesian3;
  vertical: Cartesian3;
  pitchAxis: Cartesian3;
  tilt: number;
  direction: Cartesian3;
  up: Cartesian3;
}
type Glyph = PointPrimitive | Billboard;
const safeColor = (name: string, theme: string) =>
  Color.fromCssColorString(entityColor(name, theme)) || Color.CYAN;
const symbolColor = (code: number) =>
  Color.fromBytes((code >>> 16) & 255, (code >>> 8) & 255, code & 255);
function markerShape(point: Point) {
  return point.inferred ? "triangle" : (point.symbol ?? 0) >>> 24;
}
function billboardMarker(point: Point) {
  return !!point.inferred || ((point.symbol ?? 0) >>> 24) > 1;
}
function styledMarkerImage(shape: "square" | "diamond") {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d")!;
  context.beginPath();
  if (shape === "square") context.rect(3, 3, 26, 26);
  else {
    context.moveTo(16, 2);
    context.lineTo(30, 16);
    context.lineTo(16, 30);
    context.lineTo(2, 16);
    context.closePath();
  }
  context.fillStyle = "white";
  context.fill();
  context.strokeStyle = "#424a52";
  context.lineWidth = 3;
  context.stroke();
  return canvas.toDataURL();
}
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

// The WebGPU builds supply these hooks. The default viewer
// keeps synchronous construction and picking, including for existing QA.
type PreparedDevice = {
  create(host: HTMLElement, options: Viewer.ConstructorOptions): Viewer;
  cancel(): void;
};
const pilot = Viewer as typeof Viewer & {
  prepareDevice?: () => Promise<PreparedDevice>;
  graphics?: (viewer: Viewer) => {vendor?: string; renderer?: string};
};
// Cesium calls update for every primitive during a pick. Decorative lines
// have no feature IDs. Drawing them there masks the marker underneath and
// forces another GPU readback for each overlapping stroke. Leave selectable
// geometry and GIS layers on the normal collection path.
function decorativeLines() {
  type Pass = { passes: { pick: boolean } };
  const lines = new PolylineCollection();
  // The public type elides the frame state passed by PrimitiveCollection.
  const update: (frame?: Pass) => void = lines.update.bind(lines);
  lines.update = (frame?: Pass) => {
    if (!frame?.passes.pick) update(frame);
  };
  return lines;
}

const webGPU = !!pilot.prepareDevice;
const rendererName = webGPU ? "WebGPU" : "WebGL2";
const eventGroundOffset = 2;

/** One Cesium scene drives Globe, 2D and Columbus space-time. Rust remains the source of truth. */
interface ClusterTrails {
  sorted: Point[];
  edges: [number, number][];
  byId: Map<string, Point>;
  current: () => boolean;
}

// Give the current frame a chance to reach the screen between CPU stages.
// A hidden window may stop receiving animation frames altogether.
function nextPlaybackFrame() {
  return new Promise<void>((resolve) => {
    const frame = requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
    const timer = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve();
    }, 40);
  });
}

export class SpaceTimeView {
  readonly rendererVersion = cesiumVersion;
  readonly rendererBackend = rendererName;
  viewer!: Viewer;
  resources!: CesiumResources;
  private basemap: "streets" | "none" = "none";
  private referenceVisible = true;
  gis!: GisLayers;
  onGisPick: (layer: string, id: string) => void = () => {};
  onGisError: (id: string, message: string) => void = () => {};
  displayLayer!: DisplayLayer;
  display: DisplayOptions = { ...defaultDisplay };
  controls = new EventTarget();
  ready: Promise<void>;
  disposed = false;
  recovering = false;
  renderQueued = false;
  effectError = "";
  mode = "space-time";
  private viewStates: Record<string, ViewNavigationState> = {};
  theme = "dark";
  private timeHeightValue = 2.8;
  get timeHeight() { return this.timeHeightValue; }
  set timeHeight(value: number) {
    if (this.timeHeightValue === value) return;
    this.timeHeightValue = value;
    if (this.spectate && this.mode === "space-time" && !this.physicalAltitude)
      this.placeSpectateCamera();
  }
  playbackFade = true;
  playbackFadeAmount = 50;
  private fadeDepartureMs = 800;
  playbackHistorySpan = 0;
  globeTime = false;
  globeAltitude = false;
  timeAltitude = false;
  // Persist the legacy field without re-enabling the removed on-map grab spheres.
  readonly showGrabHandles = false;
  timeAxisAnchor: [number, number] | null = null;
  private axisTextMeasure?: CanvasRenderingContext2D | null;
  private axisFrame?: {lon: number;lat: number;base: number;span: number;top: number};
  globeTimeScale = 1;
  exaggeration = 1;
  bounds: Bounds = [-122.47, 37.75, -122.36, 37.82];
  private spaceTimeFloor: Bounds | null = null;
  lo = 0;
  hi = 1;
  points: Point[] = [];
  renderPoints: Point[] = [];
  trianglePoints: Point[] = [];
  names: string[] = [];
  measurement: MeasurementStyle | null = null;
  setMeasurement(style: MeasurementStyle | null) {
    if (JSON.stringify(style) === JSON.stringify(this.measurement)) return;
    this.measurement = style;
    this.rebuild(true);
  }
  geometryFeatures: GeometryFeature[] = [];
  geometryLimited = false;
  projectionOmitted = 0;
  renderLOD = false;
  trailsLimited = false;
  trailInputEdges = 0;
  trailOutputEdges = 0;
  terrain: Terrain | null = null;
  private terrainSource?: TerrainTileSource;
  terrainGeneration = 0;
  generation = 0;
  selected = new Set<string>();
  mapCredits: string[] = [];
  playback = false;
  boxMode = false;
  box = document.createElement("div");
  tooltip = document.createElement("div");
  private hoverHintKey = "";
  private hoverHintTimer?: ReturnType<typeof setTimeout>;
  labels = { domElement: document.createElement("div") };
  markerRadius = 5;
  selectionRadius = 9;
  /** A committed single pick returns a bounded engine-owned rollback action. */
  onPick: (ids: string[], add: boolean) => void | (() => void) = () => {};
  onCluster: (bin: DisplayBin) => void = () => {};
  onClusters: (cells: DisplayCell[], add: boolean, ids: string[]) => void =
    () => {};
  onSceneChange: () => void = () => {};
  onViewportChange: () => void = () => {};
  private glyphs!: PointPrimitiveCollection;
  private triangles!: BillboardCollection;
  private arrivingPoints!: PointPrimitiveCollection;
  private arrivingTriangles!: BillboardCollection;
  private selections!: PointPrimitiveCollection;
  private shapes!: PrimitiveCollection;
  private trails!: PolylineCollection;
  private stemsPrimitive?: Primitive;
  private stemSegments = 0;
  private stemGeneration = -1;
  private stemMaterial?: Material;
  private stemGeometryBuilds = 0;
  private markersDeferred = false;
  private markerCollectionBuilds = 0;
  private markerCollectionReuses = 0;
  private playbackMarkerPatches = 0;
  private playbackMarkerReuses = 0;
  private playbackMarkerOrderFallbacks = 0;
  private playbackMarkerCompactions = 0;
  private playbackMarkerSmallRebuilds = 0;
  private playbackMarkersDirty = false;
  // Only arrivals need extra membership metadata. glyphOrder already records
  // relative order within each collection; a successful patch preserves it.
  private arrivalGlyphs = new WeakSet<Glyph>();
  private trailOrderGeneration = -1;
  private trailOrder: Point[] = [];
  private mapTrailEdges?: [number, number][];
  private clusterCost = 0;
  private stagedClusterPlayback = false;
  private clusterTrails = new WeakMap<readonly Point[], ClusterTrails>();

  // Keep expensive cluster publications from occupying every animation frame.
  // The playback clock remains continuous and each query samples its latest window.
  get playbackRefreshMs() {
    if (this.smoothPlaybackActive && this.displayLayer?.fastGroundEffects) return 100;
    if (this.residentPlaybackActive) {
      if (!this.residentEffectsActive) return 100;
      // Bloom refreshes its display packet separately from shader clipping.
      // Keep the heavier heatmap refresh on its existing cadence.
      if (this.display.mode !== "heatmap") return 140;
    }
    if (this.smoothPlaybackActive) return 250;
    // The timed commit excludes the earlier sort and trail simplification.
    // Leave room for the animation between large map updates. The render
    // clock and resident shaders still advance on every frame.
    const interval = this.stagedClusterPlayback ? 270 : 50;
    return Math.max(interval, Math.min(400, 5 * this.clusterCost));
  }
  private trailSorts = 0;
  private trailBatches: {
    line: Polyline;
    kind: "tracks" | "trails";
    points: Point[];
    ready: boolean;
  }[] = [];
  private trailGeometryReady = false;
  private trailGeometryLimited = false;
  private trailGeometryMask = 0;
  private trailStyleKey = "";
  private trailGeometryBuilds = 0;
  private trailStyleUpdates = 0;
  private trailGlobeStreamRebuilds = 0;
  private shareTrackPositions = false;
  // Native WKWebView profiling supports this path. Chrome's 100k paired
  // workload regressed, so retain canonical conversion in other runtimes.
  private trackPositionSharingEnabled = native && /Mac/.test(navigator.platform);
  private trackPositionReuses = 0;
  createResidentPlayback(points: Point[]) {
    if (this.mode !== "globe") throw Error("Local resident preview currently supports Globe only");
    return new ResidentPlayback(this.scene, points, p => this.pos(p), entity => safeColor(this.names[entity] || String(entity), this.theme));
  }
  private resident?: ResidentPlayback;
  private residentPreparation = 0;
  private pendingResident?: ResidentPlayback;
  private residentNames: string[] = [];
  private residentSourcePoints?: Point[];
  private smoothHeatmap = false;
  private residentTerrainSamples = 0;
  private residentRepresentationDirty = false;
  private geometryStyles=new Map<string,{color:Color;points:Glyph[];lines:Polyline[];fills:PickId[]}>();
  private geometryFill?:Primitive;
  private geometryBuilds=0;
  private geometryStyleUpdates=0;
  get residentPlaybackActive() { return !!this.resident; }
  get smoothPlaybackActive() { return !!this.resident || this.smoothHeatmap; }
  get smoothHeatmapActive() { return this.smoothHeatmap; }
  get residentEffectsActive() {
    return (
      !!this.resident &&
      !this.physicalAltitude &&
      (this.display.mode === "heatmap" || this.display.bloom)
    );
  }
  private canResidentGroundEffects() {
    return (
      !this.display.spatial_culling &&
      !this.physicalAltitude &&
      (this.display.mode === "heatmap" || this.display.bloom)
    );
  }
  canSmoothHeatmap() {
    return (
      !this.measurement &&
      this.display.mode === "heatmap" &&
      !this.display.bloom &&
      !this.display.spatial_culling &&
      !this.display.show_points &&
      !this.display.show_tracks &&
      !this.display.show_trails &&
      !this.physicalAltitude &&
      !this.selected.size &&
      !this.geometryFeatures.length
    );
  }
  beginSmoothHeatmap() {
    this.endResidentPlayback(); this.smoothHeatmap = true;
    this.displayLayer.setOptimizedPlayback(true);
  }
  residentPlaybackReason() {
    if (this.canSmoothHeatmap()) return "";
    if (this.layerSymbologyActive) return "Layer symbology uses standard playback";
    if (this.measurement) return "Value colors use standard rendering";
    if (!this.canResidentGroundEffects() && (this.displayLayer.active || !["points", "auto"].includes(this.display.mode))) return "Choose Points in Views for smooth playback";
    if (this.geometryFeatures.length) return "Geometry scenes use standard playback";
    return "";
  }
  async beginResidentPlayback(
    points: Point[],
    names: string[],
    timeBounds: [number, number],
    accept = () => true,
    revision?: number,
  ) {
    const reason = this.residentPlaybackReason();
    if (reason) throw Error(reason);
    const preparation = ++this.residentPreparation;
    const valid = () =>
      preparation === this.residentPreparation && !this.disposed && accept();
    // The playback pool is read-only. Plain Time and map views can use it
    // directly, including when the source contains unused EGM96 heights.
    let drawable = points;
    if (this.physicalAltitude) {
      await this.resources.prepareAltitude(points);
      if (!valid()) return false;
      drawable = points.filter((p) => this.altitudeVisible(p));
    }
    if (!drawable.length) return false;
    const samples =
      this.terrain && this.mode !== "map"
        ? await this.resources.prepareGround(
            drawable,
            async (coordinates) => {
              const first = coordinates[0];
              const result = await call("terrain_sample", {
                longitude: first[0],
                latitude: first[1],
                coordinates,
                expected_revision: revision,
              });
              return result.elevations_m as (number | null)[];
            },
            accept,
          )
        : new Map<string, number>();
    if (!valid()) return false;
    this.stopFades();
    const ground = (p: Point) =>
      this.position(
        p.lat,
        p.lon,
        undefined,
        true,
        samples.size ? samples.get(`${p.lat},${p.lon}`) : undefined,
      );
    // CPU construction yields between pages. Freeze its target Time frame
    // instead of publishing temporary axis bounds while the old drawing shows.
    const frame = this.mode === "space-time" ? timeBounds : [this.lo, this.hi];
    const timeHeight = this.timeHeightMeters;
    const elevated =
      this.mode !== "map" && (this.mode !== "globe" || this.globeTime);
    const physicalAltitude = this.physicalAltitude;
    const position = (p: Point) =>
      physicalAltitude
        ? this.pos(p)
        : Cartesian3.fromDegrees(
            p.lon,
            p.lat,
            ((samples.size ? samples.get(`${p.lat},${p.lon}`) : undefined) ??
              this.groundHeight(p.lat, p.lon)) +
              eventGroundOffset +
              (elevated
                ? timeElevationFraction(p.time, frame[0], frame[1]) * timeHeight
                : 0),
          );
    // Compute prepared positions in the target Time frame without publishing
    // that frame while the old drawing is still visible or preparation cancels.
    const candidate = new ResidentPlayback(
      this.scene,
      drawable,
      position,
      (entity) => safeColor(names[entity] || String(entity), this.theme),
      {
        points: this.display.show_points,
        tracks: this.display.show_tracks,
        pointScale: this.display.point_scale,
        pointOutline: eventCircleOutline(this.theme),
        trackOpacity: this.display.show_tracks
          ? this.display.track_opacity
          : this.display.trail_opacity,
        gapSeconds: this.display.trail_gap_minutes * 60,
        ground:
          this.display.show_trails &&
          (this.mode === "space-time" || this.globeTime || this.globeAltitude)
            ? ground
            : undefined,
        stemOpacity:
          (this.theme === "light" ? 0.4 : 0.15) * this.display.trail_opacity,
        groundTracks: this.display.show_trails ? ground : undefined,
        trailOpacity: this.display.trail_opacity,
        curvedTracks: !!this.terrain || this.physicalAltitude,
        maximumStep: this.terrain ? 1000 : 200000,
      },
      true,
    );
    // Any subsequent scene or data rebuild invalidates this staged candidate.
    const generation = this.residentPreparation;
    const candidateValid = () =>
      generation === this.residentPreparation && !this.disposed && accept();
    this.pendingResident = candidate;
    try {
      if (
        !(await candidate.prepare(candidateValid, () =>
          this.requestRender(),
        )) ||
        !candidateValid()
      ) {
        candidate.destroy();
        return false;
      }
    } catch (error) {
      candidate.destroy();
      throw error;
    } finally {
      if (this.pendingResident === candidate) this.pendingResident = undefined;
    }
    // The candidate already has full-study positions. Refresh the axis now
    // and defer rebuilding the hidden markers and trails until handoff back.
    this.releaseResidentPlayback();
    if (this.mode === "space-time" &&
        (this.lo !== timeBounds[0] || this.hi !== timeBounds[1])) {
      [this.lo, this.hi] = timeBounds;
      this.updateAxes();
    }
    this.resident = candidate;
    this.residentNames = names;
    this.residentSourcePoints =
      drawable.length === points.length ? undefined : points;
    candidate.setWindow(this.lo, this.hi);
    this.residentTerrainSamples = samples.size;
    this.residentRepresentationDirty = true;
    if (this.residentEffectsActive)
      this.displayLayer.setOptimizedPlayback(true);
    this.selections.removeAll();
    this.resident.setSelection(
      [...this.selected],
      Color.fromCssColorString(this.theme === "light" ? "#7c4b00" : "#ffd27a"),
    );
    this.glyphs.show =
      this.triangles.show =
      this.arrivingPoints.show =
      this.arrivingTriangles.show =
      this.trails.show =
        false;
    if (this.stemsPrimitive) this.stemsPrimitive.show = false;
    this.requestRender();
    return true;
  }
  residentPlaybackWindow(start: number, end: number, membership=false) {
    this.resident?.setWindow(start, end);
    if(membership && this.resident) {
      this.renderPoints=this.resident.visiblePoints();
      this.points=this.residentSourcePoints?.filter(p=>p.time>=start && p.time<=end) || this.renderPoints;
      this.projectionOmitted=this.points.length-this.renderPoints.length;
      this.names=this.residentNames;
      this.pointById=new Map(this.points.map(p=>[p.id,p]));
    }
    if (this.resident) this.requestRender();
  }
  endResidentPlayback() {
    // Direct exits such as a time scrub may precede the next data packet.
    // Restore ordinary positions in the current time frame in that case.
    if (this.resident && this.mode === "space-time" && this.residentRepresentationDirty)
      this.rebuild(true);
    else this.releaseResidentPlayback();
  }
  private releaseResidentPlayback() {
    this.residentPreparation++;
    this.smoothHeatmap=false; this.displayLayer?.setOptimizedPlayback(false);
    this.residentTerrainSamples=0;
    if (!this.resident) return;
    this.resident.destroy();
    this.resident = undefined;
    this.residentNames = [];
    this.residentSourcePoints = undefined;
    this.selectionRenderKey="";
    this.glyphs.show = this.triangles.show = this.arrivingPoints.show = this.arrivingTriangles.show = this.trails.show = true;
    this.requestRender();
  }
  private trackEventPosition(point: Point, owned = false) {
    // Only share within the synchronous marker -> stem/trail refresh below.
    // Camera-only refreshes and all other callers recompute positions, avoiding
    // a cache invalidation dependency on terrain, datum or time-height changes.
    // Duplicate source IDs must retain each occurrence's own coordinates.
    if (this.shareTrackPositions) {
      const glyph = this.glyphById.get(point.id);
      if (glyph) {
        this.trackPositionReuses++;
        return owned ? Cartesian3.clone(glyph.position) : glyph.position;
      }
    }
    return this.pos(point);
  }
  // Bounded CPU stage accounting for native playback profiling. Buffer uploads
  // happen during Cesium rendering and are measured separately by frame traces.
  private trackCpuStages: Record<
    string,
    { calls: number; totalMs: number; lastMs: number; maxMs: number }
  > = {};
  private recordTrackCpu(stage: string, start: number) {
    const elapsed = performance.now() - start;
    this.resourceGeometryMs = Math.max(this.resourceGeometryMs, elapsed);
    const sample = (this.trackCpuStages[stage] ??= {
      calls: 0,
      totalMs: 0,
      lastMs: 0,
      maxMs: 0,
    });
    sample.calls++;
    sample.totalMs += elapsed;
    sample.lastMs = elapsed;
    sample.maxMs = Math.max(sample.maxMs, elapsed);
  }
  private axes!: PolylineCollection;
  private focusLines!: PolylineCollection;
  private axisLabels!: LabelCollection;
  // Retain the empty legacy collections for renderer diagnostics and pixel probes.
  private handles!: PointPrimitiveCollection;
  private axisHandle!: PointPrimitiveCollection;
  private glyphById = new Map<string, Glyph>();
  private glyphOrder = new WeakMap<Glyph, number>();
  private pointById = new Map<string, Point>();
  private abort = new AbortController();
  private stationaryPicks?: StationaryPicks;
  private resizeObserver?: ResizeObserver;
  private focusFraction = 0.45;
  private pendingPick?: ReturnType<typeof setTimeout>;
  private pendingPickAction?: () => void;
  private pickGesture?: { clicked: boolean; reversible: boolean };
  private clickSequence?: {
    at: number;
    x: number;
    y: number;
    restore?: () => void;
  };
  onContextPick: (id: string) => void = () => {};
  onRadiusQuery: (latitude: number, longitude: number, anchor: { x: number; y: number }) => void = () => {};
  private inputSuspended = false;
  flightActive = false;
  private spectateBounceAnimationTime?: number;
  private spectate?: {
    entity: string;
    track: SpectateTrack;
    clock: PlaybackClock;
    elapsed: number;
    start: number;
    duration: number;
    offset: number;
    direction: 1 | -1;
    height: number;
    yaw: number;
    pitch: number;
  };
  get spectatingEntity() {
    return this.spectate?.entity;
  }
  // Free look can point away from Earth even at overview altitude. Resume
  // overview framing when ordinary navigation takes over.
  private flightPose = false;
  private flightKeys = new Set<string>();
  private flightFrame = 0;
  private flightLookPoint?: Cartesian2;
  private flightPointerLocked = false;
  private flightSpaceTap = 0;
  private flightTapTimer?: ReturnType<typeof setTimeout>;
  onFlightChange = () => {};
  private drag?: {
    x: number;
    y: number;
    lastX: number;
    lastY: number;
    box: boolean;
    add: boolean;
    pointer: number;
    button: number;
    navigation?: "orbit" | "zoom" | "tilt";
    moved?: boolean;
    anchor: Cartesian2;
    press?: PressPick;
    pointerOrbit?: PointerOrbit;
    rotation?: {
      target: Cartesian3;
      range: number;
      heading: number;
      tilt: number;
    };
  };
  get mapPanActive() {
    const drag = this.drag;
    return this.mode === "map" && !!drag?.moved && drag.button === 0 &&
      !drag.box && !drag.navigation;
  }
  private triangleImage = "";
  private squareImage?: string;
  private diamondImage?: string;
  layerSymbologyActive = false;
  private styledImage(shape: number) {
    return shape === 2
      ? (this.squareImage ??= styledMarkerImage("square"))
      : (this.diamondImage ??= styledMarkerImage("diamond"));
  }
  private markerImage(point: Point) {
    return point.inferred ? this.triangleImage : this.styledImage((point.symbol ?? 0) >>> 24);
  }
  private renderErrors = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleUpdates?: ReturnType<typeof idleSceneUpdates>;
  private fadeFrame = 0;
  private incomingAt = new Map<string, number>();
  private glyphStarted = new WeakMap<Glyph, number>();
  private incoming: Glyph[] = [];
  private outgoing: {
    glyph: Glyph;
    alpha: number;
    started: number;
    id: string;
    billboard: boolean;
  }[] = [];
  private fadeTrails: {
    primitive: Primitive;
    material: Material;
    started: number;
    alpha: number;
    ids: Set<string>;
    segments: number;
    kind: "stems" | "tracks" | "trails";
  }[] = [];
  private fadingTriangles!: BillboardCollection;
  private fading!: PointPrimitiveCollection;
  private occluder?: EllipsoidalOccluder;
  private occluderCamera = new Cartesian3(Number.NaN, Number.NaN, Number.NaN);
  private geometrySelectionKey = "";
  private selectionRenderKey = "";
  private glyphVisibilityKey = "";
  private trailRenderKey = "";
  private trailViewMatrix?: number[];
  private renderStarted = 0;
  private lastRendered = 0;
  private lastFrameIntervalMs = 0;
  private lastRenderCpuMs = 0;
  private renderedFrames = 0;
  private frameIntervals: number[] = [];
  private renderTimes: number[] = [];
  readonly resourceGovernor = new ResourceGovernor();
  get resourceLimits() { return this.resourceGovernor.limits; }
  private resourceTimer?: ReturnType<typeof setTimeout>;
  private resourceEpochFrames = 0;
  private resourceGeometryMs = 0;
  private lastResourceGeometryMs = 0;
  private resourceActiveLast = 0;
  private resourceActiveTotal = 0;
  private resourceActiveIntervals = 0;
  private updateRate: number | undefined;
  private geometryArcBudget = createArcBudget(0);
  private trailArcBudget = createArcBudget(0);
  private lastRaster?: Raster;
  private contextRecoveries = 0;
  private recoveryPromise?: Promise<void>;
  private automaticRenderRecovery = false;
  private lastRenderError = "";
  constructor(
    public host: HTMLElement,
    public controlsHost: HTMLElement,
    public backend: (s: string) => void,
  ) {
    this.ready = this.initialize();
  }
  get camera() {
    return this.viewer.camera;
  }
  get scene() {
    return this.viewer.scene;
  }
  get renderer() {
    return {
      domElement: this.viewer.canvas,
      backend: { isWebGPUBackend: webGPU, isWebGLBackend: !webGPU },
    };
  }
  get physicalAltitude() {
    return this.mode === "space-time" ? this.timeAltitude : this.mode === "globe" && this.globeAltitude;
  }
  get displayHeightMeters() {
    if (!this.physicalAltitude) return this.timeHeightMeters;
    const summary = this.altitudeSummary();
    return Math.max(1, summary.maximum - Math.min(0, summary.minimum));
  }
  get timeHeightMeters() {
    const b = this.bounds;
    const width =
      Math.abs(b[2] - b[0]) *
      111319.4908 *
      Math.max(0.05, Math.cos(((b[1] + b[3]) * Math.PI) / 360));
    const height = Math.abs(b[3] - b[1]) * 111319.4908;
    const extent = Math.max(100, width, height);
    // Globe starts near the surface: 12% of the study extent, capped at 50 km.
    // Its independent multiplier is logarithmic in the UI. Time is display
    // elevation, never measured altitude or a change to source coordinates.
    if (this.mode === "globe")
      return Math.min(extent * 0.12, 50000) * this.globeTimeScale;
    return (extent * Math.max(0, this.timeHeight)) / 4;
  }
  private applyUpdateRate() {
    if (!this.viewer || this.viewer.isDestroyed()) return;
    const cap = this.resourceLimits.maxFps;
    (this.viewer as { targetFrameRate: number | undefined }).targetFrameRate =
      cap === undefined ? this.updateRate : Math.min(this.updateRate ?? cap, cap);
  }
  private applyResourceGraphics() {
    if (!this.viewer || this.viewer.isDestroyed()) return;
    const limits = this.resourceLimits;
    this.viewer.resolutionScale = resolutionFor(this.host.clientWidth, this.host.clientHeight, devicePixelRatio, limits);
    this.scene.msaaSamples = limits.name === "full" ? 4 : 1;
    this.resources?.setResourceLimits(limits.tiles, limits.screenError, limits.streetCanvases);
    this.applyUpdateRate();
  }
  async checkResourcePressure() {
    if (this.disposed || this.recovering) return;
    const sample = await call("system_resources");
    if (this.disposed || this.recovering) return;
    const frameCount = this.renderedFrames - this.resourceEpochFrames;
    this.resourceEpochFrames = this.renderedFrames;
    const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
    const activeCadence = this.playback || !!this.drag
      ? activeCadenceCost(this.resourceActiveTotal, this.resourceActiveIntervals, this.resourceLimits.maxFps) : 0;
    this.resourceActiveTotal = this.resourceActiveIntervals = 0;
    if (!this.playback && !this.drag) this.resourceActiveLast = 0;
    const renderMs = frameCount >= 3 && performance.now() - this.lastRendered < 6000
      ? mean(this.renderTimes) : null;
    this.lastResourceGeometryMs = this.resourceGeometryMs;
    this.resourceGeometryMs = 0;
    if (this.resourceGovernor.update(sample, renderMs, performance.now(), this.lastResourceGeometryMs, activeCadence)) {
      this.stopFades();
      this.playbackMarkersDirty = true;
      this.applyResourceGraphics();
      this.onRepresentationInvalidated("resource-pressure");
      this.requestRender();
    }
  }
  private scheduleResourceCheck() {
    clearTimeout(this.resourceTimer);
    if (this.disposed) return;
    this.resourceTimer = setTimeout(() => {
      void this.checkResourcePressure().catch(() => {}).finally(() => this.scheduleResourceCheck());
    }, 5000);
  }
  async initialize(prepared?: PreparedDevice) {
    clearTimeout(this.resourceTimer);
    this.resourceActiveLast =
      this.resourceActiveTotal =
      this.resourceActiveIntervals =
        0;
    if (this.disposed) return;
    // This app supplies its own imagery and terrain, without Cesium ion.
    // Remove only the engine's default logo; provider-required credits remain.
    CreditDisplay.cesiumCredit = undefined!;
    const options: Viewer.ConstructorOptions = {
      creditContainer: document.getElementById("cesium-credits") || undefined,
      creditViewport: document.body,
      baseLayer: false,
      baseLayerPicker: false,
      animation: false,
      timeline: false,
      geocoder: false,
      homeButton: false,
      navigationHelpButton: false,
      sceneModePicker: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
      automaticallyTrackDataSourceClocks: false,
      sceneMode:
        this.mode === "globe"
          ? SceneMode.SCENE3D
          : this.mode === "map"
            ? SceneMode.SCENE2D
            : SceneMode.COLUMBUS_VIEW,
      scene3DOnly: false,
      mapMode2D: MapMode2D.ROTATE,
      mapProjection: new GeographicProjection(Ellipsoid.WGS84),
      requestRenderMode: true,
      maximumRenderTimeChange: Infinity,
      contextOptions: {
        // Capture renders and copies within one task; retaining the default
        // buffer between frames forces costly presentation copies in WebKit.
        webgl: { alpha: false, antialias: true, preserveDrawingBuffer: false },
      },
    };
    if (pilot.prepareDevice) {
      const device = prepared ?? await pilot.prepareDevice();
      if (this.disposed) {
        device.cancel();
        return;
      }
      try {
        this.viewer = device.create(this.host, options);
      } catch (error) {
        device.cancel();
        throw error;
      }
      const adapter = pilot.graphics?.(this.viewer);
      if (adapter?.renderer) this.resourceGovernor.setGraphicsRenderer(adapter.renderer);
    } else {
      this.viewer = new Viewer(this.host, options);
    }
    const gl = webGPU ? null : this.viewer.canvas.getContext("webgl2");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    if (gl)
      this.resourceGovernor.setGraphicsRenderer(
        String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)),
      );
    this.viewer.resolutionScale = resolutionFor(
      this.host.clientWidth,
      this.host.clientHeight,
      devicePixelRatio,
      this.resourceLimits,
    );
    const scene = this.viewer.scene;
    // WebGPU's flat map uses rays for locations and a separate ID buffer
    // for selections. Skip the full-screen depth copy on each map frame.
    if (webGPU) scene.useDepthPicking = this.mode !== "map";
    if (webGPU) this.stationaryPicks = new StationaryPicks(
      scene, this.abort.signal, () => this.playback || !!this.drag || this.renderQueued,
      pixel => this.centerEventAt(pixel),
    );
    scene.backgroundColor = Color.fromCssColorString(
      this.theme === "light" ? "#e5e9ef" : "#0e1420",
    );
    scene.globe.baseColor = Color.fromCssColorString(
      this.theme === "light" ? "#c9d2df" : "#2f3c50",
    );
    scene.globe.enableLighting = false;
    scene.globe.depthTestAgainstTerrain = false;
    scene.globe.maximumScreenSpaceError = 2;
    if (scene.skyAtmosphere) scene.skyAtmosphere.show = false;
    if (scene.skyBox) scene.skyBox.show = false;
    if (scene.sun) scene.sun.show = false;
    if (scene.moon) scene.moon.show = false;
    scene.fog.enabled = false;
    scene.screenSpaceCameraController.enableCollisionDetection = false;
    scene.screenSpaceCameraController.minimumZoomDistance = 2;
    scene.screenSpaceCameraController.maximumZoomDistance = 8e7;
    // Keep native left-drag/pinch support. All orbit/zoom bindings below are
    // explicit; no free-look, automatic tilt, momentum or throw-to-keep-moving.
    const controller = scene.screenSpaceCameraController;
    // Cesium 1.146's input loop still applies a short decay at zero. Its
    // momentum branch is skipped at one; release tests verify an exact stop.
    controller.inertiaSpin =
      controller.inertiaTranslate =
      controller.inertiaZoom =
        1;
    controller.enableLook = false;
    controller.lookEventTypes = undefined;
    controller.zoomEventTypes = [CameraEventType.PINCH];
    controller.tiltEventTypes = undefined;
    controller.enableTilt = false;
    controller.enableRotate = this.mode !== "map";
    controller.maximumTiltAngle = CesiumMath.toRadians(85);
    this.resources = new CesiumResources(this.viewer, () =>
      this.requestRender(),
    );
    this.gis = new GisLayers(this.viewer);
    this.gis.onError = (id, message) => this.onGisError(id, message);
    this.resources.setMode(this.mode);
    this.setReferenceVisible(this.referenceVisible);
    scene.globe.show = true;
    // Renderer recovery creates a new scene; no cached primitive may survive it.
    this.stemsPrimitive = undefined;
    this.stemMaterial = undefined;
    this.stemGeneration = -1;
    this.glyphById.clear();
    this.playbackMarkersDirty = false;
    this.arrivalGlyphs = new WeakSet();
    this.glyphs = scene.primitives.add(new PointPrimitiveCollection());
    this.triangles = scene.primitives.add(new BillboardCollection());
    this.arrivingPoints = scene.primitives.add(new PointPrimitiveCollection());
    this.arrivingTriangles = scene.primitives.add(new BillboardCollection());
    this.fading = scene.primitives.add(new PointPrimitiveCollection());
    this.fadingTriangles = scene.primitives.add(new BillboardCollection());
    this.selections = scene.primitives.add(new PointPrimitiveCollection());
    this.shapes = scene.primitives.add(new PrimitiveCollection());
    this.trailBatches = [];
    this.trailGeometryReady = false;
    this.trailGeometryMask = 0;
    this.trailStyleKey = "";
    this.trails = scene.primitives.add(decorativeLines());
    this.axes = scene.primitives.add(decorativeLines());
    this.focusLines = scene.primitives.add(decorativeLines());
    this.axisLabels = scene.primitives.add(new LabelCollection());
    this.handles = scene.primitives.add(new PointPrimitiveCollection());
    this.axisHandle = scene.primitives.add(new PointPrimitiveCollection());
    this.displayLayer = new DisplayLayer(this);
    if (webGPU) this.displayLayer.diagnostics.renderer = "cesium-webgpu";
    this.idleUpdates = idleSceneUpdates(
      (rate) => {
        // Cesium accepts undefined to restore display cadence; its declaration
        // lists only number even though the runtime setter supports both.
        this.updateRate = rate;
        this.applyUpdateRate();
      },
      () =>
        this.playback ||
        !!this.drag ||
        (this.spectate !== undefined && this.spectate.offset !==
          (this.spectate.direction === 1 ? this.spectate.duration : 0)) ||
        this.flightKeys.size > 0 ||
        this.renderQueued ||
        this.scene.mode === SceneMode.MORPHING ||
        !this.scene.globe.tilesLoaded ||
        this.displayLayer.updating ||
        this.resources.status.basemapPending > 0 ||
        this.resources.status.terrainPendingTiles > 0,
    );
    for (const type of [
      "pointerdown",
      "pointermove",
      "wheel",
      "keydown",
      "touchstart",
      "touchmove",
    ]) {
      this.host.addEventListener(type, () => this.idleUpdates?.wake(), {
        capture: true,
        passive: true,
        signal: this.abort.signal,
      });
    }
    this.triangleImage = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M12 2 23 22H1Z" fill="white" stroke="white" stroke-width="1"/></svg>')}`;
    this.labels.domElement.className = "scene-labels";
    this.labels.domElement.style.pointerEvents = "none";
    this.box.className = "selection-box";
    this.box.style.display = "none";
    this.tooltip.className = "scene-tooltip";
    this.hideTooltip();
    this.tooltip.style.pointerEvents = "none";
    this.host.append(this.labels.domElement, this.box, this.tooltip);
    this.bindCanvas();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
    this.camera.percentageChanged = 0.01;
    this.camera.changed.addEventListener(() => {
      this.idleUpdates?.wake();
      this.hideTooltip();
      this.controls.dispatchEvent(new Event("change"));
      this.displayLayer.cameraChanged();
      // Viewport loading is throttled separately and must follow a held drag.
      // Keep expensive scene bookkeeping on the trailing idle timer.
      this.onViewportChange();
      this.settleNavigation();
    });
    const stabilizeCamera = cameraStabilizer(this.camera);
    scene.preUpdate.addEventListener(() => {
      const now = performance.now();
      this.updateGlobeFlight(now);
      this.updateSpectate(now);
      stabilizeCamera(scene.mode);
      // Cesium updates at the active cadence even when request-render mode
      // skips a draw. Slow/sparse pointer events are not slow rendering.
      if (this.playback || this.drag) {
        if (this.resourceActiveLast) {
          this.resourceActiveTotal += now - this.resourceActiveLast;
          this.resourceActiveIntervals++;
        }
        this.resourceActiveLast = now;
      } else this.resourceActiveLast = 0;
    });
    scene.preRender.addEventListener(() => {
      this.constrainCamera();
      if (this.updateSpaceTimeFloor()) this.updateAxes();
      this.renderStarted = performance.now();
    });
    scene.postRender.addEventListener(() => {
      const now = performance.now(),
        interval = now - this.lastRendered;
      this.lastFrameIntervalMs = this.lastRendered ? interval : 0;
      this.lastRenderCpuMs = now - this.renderStarted;
      // Idle gaps are intentional in request-render mode, not dropped frames.
      if (interval > 250) {
        this.frameIntervals = [];
        this.renderTimes = [];
      } else this.frameIntervals.push(interval);
      this.renderTimes.push(now - this.renderStarted);
      if (this.frameIntervals.length > 120) this.frameIntervals.shift();
      if (this.renderTimes.length > 120) this.renderTimes.shift();
      this.lastRendered = now;
      this.renderedFrames++;
      this.renderQueued = false;
      this.controls.dispatchEvent(new Event("frame"));
    });
    scene.renderError.addEventListener((_scene, error) => {
      console.error("Cesium render failure", error);
      this.effectError = String(error?.message || error);
      this.lastRenderError = String(error?.stack || error).slice(0, 8192);
      this.renderErrors++;
      this.viewer.useDefaultRenderLoop = false;
      this.backend(rendererName + " · rendering error; click to refresh map");
      // Recreate all Cesium resources once; retries of a broken primitive just
      // leave the default render loop stopped across every map mode.
      if (!this.automaticRenderRecovery && !this.recoveryPromise) {
        this.automaticRenderRecovery = true;
        void this.recoverRenderer(false);
      }
    });
    if (!webGPU) {
      this.viewer.canvas.addEventListener(
        "webglcontextlost",
        (event) => {
          event.preventDefault();
          this.recovering = true;
          this.viewer.useDefaultRenderLoop = false;
          this.backend("WebGL2 · graphics context lost; waiting for restoration");
        },
        { signal: this.abort.signal },
      );
      this.viewer.canvas.addEventListener(
        "webglcontextrestored",
        () => {
          void this.recoverRenderer(false);
        },
        { signal: this.abort.signal },
      );
    }
    // TimeScope owns picking/table linkage; Cesium's default handler also
    // queries imagery with a 3D-only ray and throws in 2D/Columbus views.
    this.viewer.screenSpaceEventHandler.removeInputAction(
      ScreenSpaceEventType.LEFT_CLICK,
    );
    this.viewer.screenSpaceEventHandler.removeInputAction(
      ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
    );
    // Construction is only one stage of recovery. Keep its warning until the
    // retained resources and camera have also been restored.
    if (!this.recovering) this.backend(rendererName);
    this.rebuild();
    this.fit();
    this.applyResourceGraphics();
    try {
      await this.checkResourcePressure();
    } catch {
      /* Retain graphics hints when OS sampling is unavailable. */
    }
    this.resourceEpochFrames = this.renderedFrames;
    this.scheduleResourceCheck();
  }
  /** A fresh renderer retains the workspace, selection, camera and map layers. */
  async recoverRenderer(manual = true) {
    if (this.disposed) return;
    if (this.recoveryPromise) return this.recoveryPromise;
    if (manual) this.automaticRenderRecovery = false;
    this.setGlobeFlight(false);
    this.recovering = true;
    this.backend(rendererName + " · refreshing map renderer");
    this.recoveryPromise = Promise.resolve()
      .then(() => this.recoverGraphicsContext(manual))
      .finally(() => {
        this.recoveryPromise = undefined;
      });
    return this.recoveryPromise;
  }
  private async recoverGraphicsContext(manual = false) {
    if (this.disposed) return;
    if (!manual && this.contextRecoveries >= 1) {
      this.recovering = false;
      this.effectError =
        "Graphics recovery stopped after a repeated failure. Click Reset map to refresh the map. Workspace data remains available.";
      this.backend(rendererName + " · repeated graphics failure; click to refresh map");
      return;
    }
    this.contextRecoveries++;
    const camera = this.captureCamera(),
      clockTime = this.viewer.clock.currentTime.clone(),
      datum = this.resources.status.verticalDatum,
      packet = this.displayLayer.packet,
      gisLayers = this.gis.descriptors;
    let replacement: PreparedDevice | undefined;
    try {
      // Resolve the adapter before tearing down the previous viewer. If
      // acquisition fails the camera and layers are still available for retry.
      if (pilot.prepareDevice) {
        replacement = await pilot.prepareDevice();
        if (this.disposed) {
          replacement.cancel();
          return;
        }
      }
      this.releaseResidentPlayback();
      this.stopFades();
      clearTimeout(this.idleTimer);
      clearTimeout(this.resourceTimer);
      this.resizeObserver?.disconnect();
      this.idleUpdates?.dispose();
      this.idleUpdates = undefined;
      this.abort.abort();
      this.displayLayer.dispose();
      this.resources.dispose();
      this.gis.dispose();
      if (!this.viewer.isDestroyed()) this.viewer.destroy();
      this.abort = new AbortController();
      this.renderErrors = 0;
      this.renderQueued = false;
      this.selectionRenderKey = "";
      this.trailRenderKey = "";
      this.occluder = undefined;
      this.ready = this.initialize(replacement);
      replacement = undefined;
      await this.ready;
      if (this.disposed) return;
      await this.resources.setBasemap(this.basemap);
      await this.gis.sync(gisLayers);
      this.setTerrainDatum(datum);
      await this.resources.setTerrain(
        this.terrain,
        this.exaggeration,
        () => !this.disposed,
        this.terrainSource,
      );
      if (this.disposed) return;
      await this.resources.prepareAltitude(this.points);
      this.rebuild(true);
      this.restoreCamera(camera);
      this.viewer.clock.currentTime = clockTime;
      if (this.lastRaster) await this.resources.setRasters(this.lastRaster);
      if (packet) await this.displayLayer.set(packet, this.display);
      this.recovering = false;
      this.effectError = "";
      this.backend(rendererName + " · graphics restored");
      this.requestRender();
    } catch (error) {
      replacement?.cancel();
      console.error("Cesium graphics recovery failed", error);
      this.recovering = false;
      this.effectError = String(error);
      this.backend(rendererName + " · graphics recovery failed; click to refresh map");
    }
  }
  groundHeight(lat: number, lon: number) {
    return this.resources?.groundHeight(lat, lon) ?? 0;
  }
  position(
    lat: number,
    lon: number,
    epoch?: number,
    groundOnly = false,
    sampledGround?: number,
  ): Cartesian3 {
    let height = (sampledGround ?? this.groundHeight(lat, lon)) + eventGroundOffset;
    if (
      !groundOnly &&
      !this.physicalAltitude &&
      this.mode !== "map" &&
      (this.mode !== "globe" || this.globeTime) &&
      epoch !== undefined
    )
      height +=
        timeElevationFraction(epoch, this.lo, this.hi) * this.timeHeightMeters;
    return Cartesian3.fromDegrees(lon, lat, height);
  }
  groundPosition(lat: number, lon: number) {
    return this.position(lat, lon, undefined, true);
  }
  altitudeSummary() {
    let known = 0, approximate = 0, minimum = Infinity, maximum = -Infinity;
    for (const point of this.points) {
      const height = this.resources?.altitudeHeight(point);
      if (height == null) continue;
      known++;
      if (point.altitude?.reference === "reported") approximate++;
      minimum = Math.min(minimum, height); maximum = Math.max(maximum, height);
    }
    return { known, omitted: this.points.length - known, approximate,
      minimum: known ? minimum : 0, maximum: known ? maximum : 0 };
  }
  private altitudeVisible(point: Point) {
    return (
      !this.physicalAltitude || this.resources.altitudeHeight(point) !== null
    );
  }
  pos(point: Point) {
    if (this.physicalAltitude)
      return Cartesian3.fromDegrees(
        point.lon,
        point.lat,
        this.resources.altitudeHeight(point) ?? 0,
      );
    return this.position(point.lat, point.lon, point.time);
  }
  project(position: Cartesian3): Cartesian2 | undefined {
    if (!this.viewer || this.disposed) return undefined;
    if (this.mode === "globe") {
      if (
        !this.occluder ||
        !Cartesian3.equals(this.camera.positionWC, this.occluderCamera)
      ) {
        this.occluder = new EllipsoidalOccluder(
          Ellipsoid.WGS84,
          this.camera.positionWC,
        );
        Cartesian3.clone(this.camera.positionWC, this.occluderCamera);
      }
      if (!this.occluder.isPointVisible(position)) return undefined;
    }
    const p = this.scene.cartesianToCanvasCoordinates(position);
    return p && finite(p.x) && finite(p.y) ? p : undefined;
  }
  readonly nativeSnapshots = false;
  onRepresentationInvalidated: (reason: string) => void = () => {};
  onSnapshotError: (error: unknown) => void = () => {};

  // Stage an aggregate packet without changing the visible scene or filter.
  // The array itself is the key so obsolete packets cannot install a plan for
  // another sample. All other views keep the ordinary synchronous path.
  async prepareClusterTrails(
    { points, byId }: { points: Point[]; byId: Map<string, Point> },
    accept: () => boolean,
    stopping = false,
  ) {
    if (this.mode !== "map" || !this.displayLayer.replacesEvents || this.physicalAltitude ||
        points.length < 10000 || points.length > 100000 || this.selected.size ||
        !(this.display.show_tracks || this.display.show_trails) ||
        points.some(p => p.inferred || p.shapeCenter) || !this.mapProjector()) return;
    // On pause, reuse the same validated packet and line buffers without
    // waiting for animation frames once the playback clock has stopped.
    if (!stopping) await nextPlaybackFrame();
    if (!accept() || this.disposed || this.playback === stopping || this.mode !== "map") return;
    const started = performance.now();
    const sorted = orderedTrails(points);
    // A quick sort at the default marker budget leaves time for geometry.
    // Keep a separate frame for larger packets and slower devices.
    if (!stopping && (points.length > 20000 || performance.now() - started >= 4))
      await nextPlaybackFrame();
    if (!accept() || this.disposed || this.playback === stopping || this.mode !== "map" || !this.mapProjector()) return;
    const pose = this.trailPose();
    const edges = trailEdges(sorted, this.trailProjector(sorted, true), this.selected,
      this.display.trail_pixels, this.display.trail_gap_minutes);
    const current = () => {
      if (this.playback === stopping || this.mode !== "map" || this.physicalAltitude) return false;
      const now = this.trailPose();
      return now.key === pose.key && now.matrix.every((v, i) =>
        Math.abs(v - pose.matrix[i]) <= (i >= 12 && i <= 14 ? 1e-5 : 1e-12));
    };
    this.clusterTrails.set(points, { sorted, edges, byId, current });
    if (!stopping) await nextPlaybackFrame();
  }

  requestSnapshot(args: SnapshotArgs, _intent: SnapshotRequestIntent, signal?: AbortSignal): Promise<SnapshotModel> {
    return call("view_snapshot_v1", args, signal);
  }
  /** Classic keeps its established renderer operations; native overrides this
   * boundary to commit the entire candidate without intermediate publications. */
  async publishSnapshot(_model: SnapshotModel, application: SnapshotApplication, accept: () => boolean): Promise<SnapshotPublication> {
    await this.ready;
    if (!accept() || this.disposed) return { kind: "stale" };
    this.setMeasurement(application.measurement);
    this.setDisplayOptions(application.display);
    this.setGlobeTime(application.globeTime, application.globeTimeScale);
    this.setGlobeAltitude(!!application.globeAltitude);
    this.setTimeAltitude(!!application.timeAltitude);
    this.timeHeight = application.timeHeight;
    this.setTheme(application.theme);
    if (application.rebuild) this.rebuild(true);
    const data = application.data;
    const started = performance.now();
    const staged = data ? this.clusterTrails?.get(data.points) : undefined;
    const dataChanged = data ? await this.setData([...data.points], [...data.names], [...data.studyBounds], [...data.timeBounds], [...data.geometries], accept, true, staged) : false;
    if (!accept()) return { kind: "stale" };
    this.setFocus(application.focus);
    if (data || application.displayPacket !== this.displayLayer.packet) {
      const effectsAlreadyUpdating = this.displayLayer.updating;
      const effects = this.displayLayer.set(application.displayPacket, application.display);
      if (application.awaitEffects) await effects;
      else if (!effectsAlreadyUpdating) void effects.catch(error => this.onSnapshotError(error));
      if (!accept()) return { kind: "stale" };
      if (data) this.rebuildTrails();
    }
    this.setSelection([...application.selection]);
    if (data) this.stagedClusterPlayback = !!staged;
    if (data && this.playback && application.displayPacket?.aggregated && !application.display.bloom) {
      const cost = performance.now() - started;
      this.clusterCost = this.clusterCost ? 0.7 * this.clusterCost + 0.3 * cost : cost;
    } else if (data) this.clusterCost = 0;
    return { kind: "accepted", dataChanged };
  }
  /** Leaf barrier. Classic request/publication work is owned by main's tails. */
  async snapshotIdle(): Promise<void> {}
  async navigationIdle(): Promise<void> { await this.ready; }

  async setData(
    points: Point[],
    names: string[],
    bounds?: number[],
    timeBounds?: [number, number],
    geometries: GeometryFeature[] = [],
    accept = () => true,
    displayPacketWillFollow = false,
    trails?: ClusterTrails,
  ) {
    await this.ready;
    if (!accept() || this.disposed) return false;
    await this.resources.prepareAltitude(points);
    if (!accept() || this.disposed) return false;
    const same =
      points.length === this.points.length &&
      names.join("\0") === this.names.join("\0") &&
      (!bounds || bounds.every((v, i) => v === this.bounds[i])) &&
      (!timeBounds ||
        (timeBounds[0] === this.lo && timeBounds[1] === this.hi)) &&
      JSON.stringify(geometries) === JSON.stringify(this.geometryFeatures) &&
      points.every((p, i) => {
        const q = this.points[i];
        return (
          p.id === q.id &&
          p.lat === q.lat &&
          p.lon === q.lon &&
          p.time === q.time &&
          p.entity === q.entity &&
          p.value === q.value &&
          p.symbol === q.symbol &&
          p.altitude?.meters === q.altitude?.meters &&
          p.altitude?.reference === q.altitude?.reference &&
          p.inferred === q.inferred &&
          p.shapeCenter === q.shapeCenter
        );
      });
    if (same && !this.residentRepresentationDirty) return false;
    const old = this.playback
      ? this.playbackFade && this.points !== this.renderPoints
        ? new Map(this.renderPoints.map((p) => [p.id, p]))
        : this.pointById
      : undefined;
    const markerPositionsUnchanged =
      this.mode === "map" ||
      (this.mode === "globe" && !this.globeTime) ||
      ((!bounds || bounds.every((v, i) => v === this.bounds[i])) &&
        (!timeBounds ||
          (timeBounds[0] === this.lo && timeBounds[1] === this.hi)));
    this.points = points;
    const recent = recentHistorySpan(points, geometries);
    // Preserve cadence across empty gaps so a short history can find the next
    // observation instead of collapsing to an unreachably small time window.
    if (recent > 0) this.playbackHistorySpan = recent;
    this.names = names;
    this.geometryFeatures = geometries;
    if (bounds) this.bounds = bounds.slice(0, 4) as Bounds;
    if (timeBounds) [this.lo, this.hi] = timeBounds;
    this.rebuild(true, old, !displayPacketWillFollow, markerPositionsUnchanged, trails?.current() ? trails : undefined);
    this.residentRepresentationDirty=false;
    return true;
  }
  setTheme(theme: string) {
    if (this.theme === theme) return;
    this.theme = theme;
    if (!this.viewer) return;
    applySceneAppearance(this.scene, theme, this.referenceVisible);
    this.rebuild(true);
  }
  setGlobeTimeScale(scale: number) {
    if (this.globeTimeScale === scale) return;
    this.globeTimeScale = scale;
    if (this.mode === "globe" && this.globeTime) {
      if (this.spectate) this.placeSpectateCamera();
      this.rebuild(true);
    }
  }
  setGlobeTime(enabled: boolean, scale = this.globeTimeScale) {
    if (this.globeTime === enabled && this.globeTimeScale === scale) return;
    const wasAltitude = this.physicalAltitude;
    this.globeTime = enabled;
    if (enabled) this.globeAltitude = false;
    this.globeTimeScale = scale;
    if (this.spectate && this.mode === "globe") {
      if (wasAltitude !== this.physicalAltitude) this.setGlobeFlight(false);
      else this.placeSpectateCamera();
    }
    if (this.mode === "globe" || wasAltitude !== this.physicalAltitude)
      this.rebuild(true);
  }
  setGlobeAltitude(enabled: boolean) { this.setAltitude("globe", enabled); }
  setTimeAltitude(enabled: boolean) { this.setAltitude("space-time", enabled); }
  private setAltitude(mode: "globe" | "space-time", enabled: boolean) {
    if ((mode === "globe" ? this.globeAltitude : this.timeAltitude) === enabled) return;
    if (mode === "globe") {
      this.globeAltitude = enabled;
      if (enabled) this.globeTime = false;
    } else this.timeAltitude = enabled;
    if (this.mode === mode) {
      if (this.spectate) this.setGlobeFlight(false);
      if (enabled) void this.displayLayer.set(null, this.display);
      this.rebuild(true);
    }
  }
  setMode(mode: string, remember = true) {
    if (!this.viewer || this.disposed) {
      this.mode = mode;
      return;
    }
    if (this.mode === mode) return;
    if (remember) this.rememberView();
    this.cancelNavigation();
    this.flightPose = false;
    this.cancelPendingPick();
    this.mode = mode;
    if (webGPU) this.scene.useDepthPicking = mode !== "map";
    this.scene.screenSpaceCameraController.enableRotate = mode !== "map";
    const desired =
      mode === "globe"
        ? SceneMode.SCENE3D
        : mode === "map"
          ? SceneMode.SCENE2D
          : SceneMode.COLUMBUS_VIEW;
    if (desired === SceneMode.SCENE3D) this.scene.morphTo3D(0);
    else if (desired === SceneMode.SCENE2D) this.scene.morphTo2D(0);
    else this.scene.morphToColumbusView(0);
    this.scene.completeMorph();
    this.resources.setMode(mode);
    this.scene.globe.show = true;
    this.stopFades();
    this.rebuild();
    if (!this.restoreCurrentView()) this.fit();
    this.onSceneChange();
  }
  rebuild(
    _keepGeography = false,
    previous?: Map<string, Point>,
    refreshDisplay = true,
    markerPositionsUnchanged = false,
    prepared?: ClusterTrails,
  ) {
    if (!this.viewer || this.disposed) return;
    this.releaseResidentPlayback();
    const rebuildStarted = performance.now();
    const priorOrder = this.trailOrderGeneration === this.generation ? this.trailOrder : undefined;
    const priorEdges = previous && priorOrder && this.mapTrailEdges && this.mode === "map" &&
      this.trailPose().matches ? this.mapTrailEdges : undefined;
    this.mapTrailEdges = undefined;
    this.generation++;
    this.trailOrder = [];
    // Geography fills the visible ground independently of the inset reference
    // frame used by the time axis. Never clip it to the study or axis frame.
    this.scene.globe.cartographicLimitRectangle = Rectangle.clone(
      Rectangle.MAX_VALUE,
    );
    // Keep departure timestamps across playback packets. A new playback packet must
    // not erase an afterimage or restart its departure clock.
    if (!previous) this.stopFades();
    else {
      cancelAnimationFrame(this.fadeFrame);
      this.fadeFrame = 0;
      this.incoming = [];
    }
    const now = performance.now();
    // Resolve styles once per entity, rather than parsing CSS for every event.
    const colors = this.names.map((name, i) =>
      safeColor(name || String(i), this.theme),
    );
    const colorFor = (entity: number) =>
      colors[entity] || safeColor(String(entity), this.theme);
    const { color: outlineColor, width: outlineWidth } = eventCircleOutline(this.theme);
    const incomingIds = prepared?.byId ?? new Map<string, Point>();
    if (!prepared) for (const p of this.points) incomingIds.set(p.id, p);
    for (const id of this.incomingAt.keys())
      if (!incomingIds.has(id)) this.incomingAt.delete(id);
    this.pruneFades(now, incomingIds);
    const departed: Point[] = [];
    let newAfterimages = 0;
    if (previous && this.playbackFade && this.resourceLimits.afterimages)
      for (const p of previous.values())
        if (!incomingIds.has(p.id)) {
          if (departed.length < this.resourceLimits.fadeSegments)
            departed.push(p);
          if (
            !this.display.show_points ||
            !this.glyphById.get(p.id)?.show ||
            newAfterimages >= this.resourceLimits.afterimages
          )
            continue;
          newAfterimages++;
          const color = p.symbol ? symbolColor(p.symbol) : this.measurement
            ? Color.fromCssColorString(
                measurementColor(p.value, this.measurement),
              )
            : colorFor(p.entity);
          const billboard = billboardMarker(p);
          const glyph: Glyph = billboard
            ? this.fadingTriangles.add({
                position: this.pos(p),
                image: this.markerImage(p),
                color,
                width: 11 * this.display.point_scale,
                height: 11 * this.display.point_scale,
              })
            : this.fading.add({
                position: this.pos(p),
                color,
                pixelSize: 8 * this.display.point_scale,
                outlineColor,
                outlineWidth,
              });
          // No pick ID: afterimages never enter selection, queries or analysis.
          this.outgoing.push({
            glyph,
            alpha: color.alpha,
            started: now,
            id: p.id,
            billboard,
          });
        }
    this.addFadeTrails(departed, now);
    if (previous && departed.length)
      this.addFadeTracks(previous, new Set(departed.map((p) => p.id)), now, priorOrder, priorEdges);
    // Bound transient history separately from the current event packet.
    this.pruneFades(now);
    // A staged map packet already excludes shape centers and physical
    // altitude. Keep the array identity so the next fade reuses pointById.
    const renderPoints =
      prepared || (this.display.show_shape_centers && !this.physicalAltitude)
        ? this.points
        : this.points.filter(
            (p) =>
              (this.display.show_shape_centers || !p.shapeCenter) &&
              this.altitudeVisible(p),
          );
    const nextPointById = incomingIds;
    // Keep sampled points for exact tracks and queries, but defer invisible
    // markers while clusters replace every event. setSelection restores them
    // if a pick needs individual evidence or the next packet leaves clusters.
    this.markersDeferred = this.mode === "map" &&
      this.displayLayer.replacesEvents && !this.selected.size &&
      (!!prepared || !renderPoints.some(p => p.inferred));
    if (previous && this.playbackFade && !this.markersDeferred)
      for (const p of renderPoints)
        if (!previous.has(p.id)) this.incomingAt.set(p.id, now);
    // Style/projection changes can patch resident glyphs. Preserve canonical
    // packet order and shape; moving-window fades retain their separate batches.
    const reuseMarkers =
      !this.markersDeferred &&
      (!previous || !this.playbackFade) &&
      !this.arrivingPoints.length &&
      !this.arrivingTriangles.length &&
      this.glyphs.length + this.triangles.length === renderPoints.length &&
      this.glyphById.size === renderPoints.length &&
      this.renderPoints.length === renderPoints.length &&
      renderPoints.every((p, i) => {
        const old = this.renderPoints[i];
        return p.id === old.id && billboardMarker(p) === billboardMarker(old);
      });
    // With fades off, unchanged membership already has a cheap resident path.
    // Avoid planning a delta or copying the old packet for those time-only edits.
    const playbackPlan =
      previous && !reuseMarkers && !this.markersDeferred
        ? nextPointById.size !== this.points.length
          ? "order"
          : this.playbackMarkerPlan(renderPoints, now)
        : undefined;
    const patchPlayback = playbackPlan === "patch";
    if (playbackPlan === "order") this.playbackMarkerOrderFallbacks++;
    if (playbackPlan === "capacity") this.playbackMarkerCompactions++;
    if (playbackPlan === "small") this.playbackMarkerSmallRebuilds++;
    if (patchPlayback) {
      this.playbackMarkerPatches++;
      this.playbackMarkersDirty = true;
      for (const [id, glyph] of this.glyphById) {
        const p = nextPointById.get(id);
        if (
          !p ||
          (!this.display.show_shape_centers && p.shapeCenter) ||
          this.markerBucket(p, now) !== this.residentMarkerBucket(glyph)
        ) {
          glyph.show = false;
          this.glyphById.delete(id);
        }
      }
    } else if (reuseMarkers) this.markerCollectionReuses++;
    else {
      this.markerCollectionBuilds++;
      this.glyphs.removeAll();
      this.triangles.removeAll();
      this.arrivingPoints.removeAll();
      this.arrivingTriangles.removeAll();
      this.glyphById.clear();
      this.glyphOrder = new WeakMap();
      this.arrivalGlyphs = new WeakSet();
      this.playbackMarkersDirty = false;
    }
    if (!previous) this.playbackMarkersDirty = false;
    const previousPoints = this.pointById;
    this.renderPoints = renderPoints;
    this.pointById = nextPointById;
    this.trianglePoints = prepared ? [] : this.points.filter((p) => p.inferred);
    this.projectionOmitted = 0;
    let glyphIndex = 0;
    for (const p of this.markersDeferred ? [] : this.renderPoints) {
      const color = p.symbol ? symbolColor(p.symbol) : this.measurement
        ? Color.fromCssColorString(measurementColor(p.value, this.measurement))
        : colorFor(p.entity);
      const show =
        this.display.show_points &&
        (p.inferred ||
          !this.displayLayer.replacesEvents ||
          this.selected.has(p.id));
      // Cesium individually uploads sparse per-point edits (<10% dirty). On
      // WebKit/Metal each tiny upload can copy/fence the buffer. Isolate arrivals
      // so fade updates affect an entire small batch instead of the static scene.
      const started = this.incomingAt.get(p.id);
      const arriving = started !== undefined && now - started < 180;
      let glyph: Glyph;
      const resident =
        (reuseMarkers || patchPlayback) && this.glyphById.get(p.id);
      if (resident) {
        glyph = resident;
        const old = previousPoints.get(p.id);
        if (
          !patchPlayback ||
          !markerPositionsUnchanged ||
          !old ||
          old.lat !== p.lat ||
          old.lon !== p.lon ||
          old.time !== p.time ||
          old.altitude?.meters !== p.altitude?.meters ||
          old.altitude?.reference !== p.altitude?.reference
        )
          glyph.position = this.pos(p);
        if (patchPlayback) this.playbackMarkerReuses++;
        glyph.color = color;
        glyph.show = show;
        if (billboardMarker(p)) {
          const marker = glyph as Billboard;
          if (!old || markerShape(p) !== markerShape(old))
            marker.image = this.markerImage(p);
          marker.width = 11 * this.display.point_scale;
          marker.height = 11 * this.display.point_scale;
        } else {
          const point = glyph as PointPrimitive;
          point.pixelSize = 8 * this.display.point_scale;
          point.outlineColor = outlineColor;
          point.outlineWidth = outlineWidth;
        }
      } else if (billboardMarker(p))
        glyph = (arriving ? this.arrivingTriangles : this.triangles).add({
          position: this.pos(p),
          id: { kind: "event", id: p.id } satisfies PickId,
          image: this.markerImage(p),
          color,
          width: 11 * this.display.point_scale,
          height: 11 * this.display.point_scale,
          show,
        });
      else
        glyph = (arriving ? this.arrivingPoints : this.glyphs).add({
          position: this.pos(p),
          id: { kind: "event", id: p.id } satisfies PickId,
          color,
          pixelSize: 8 * this.display.point_scale,
          outlineColor,
          outlineWidth,
          show,
        });
      if (!resident && arriving) this.arrivalGlyphs.add(glyph);
      this.glyphById.set(p.id, glyph);
      this.glyphOrder.set(glyph, glyphIndex++);
      if (arriving) {
        const f = Math.min(1, (now - started!) / 180);
        glyph.color = color.withAlpha(f * f * (3 - 2 * f));
        this.glyphStarted.set(glyph, started!);
        this.incoming.push(glyph);
      }
    }
    this.buildGeometryFeatures();
    this.shareTrackPositions =
      this.trackPositionSharingEnabled &&
      this.pointById.size === this.points.length;
    try {
      this.setSelection([...this.selected]);
      this.updateAxes();
      this.rebuildTrails(prepared);
    } finally {
      this.shareTrackPositions = false;
    }
    // Main refresh supplies the new packet immediately after setData. Avoid
    // starting a worker for the obsolete packet and then cancelling it.
    if (refreshDisplay && this.displayLayer.packet)
      void this.displayLayer.set(this.displayLayer.packet, this.display);
    if (
      previous &&
      (this.incoming.length || this.outgoing.length || this.fadeTrails.length)
    )
      this.advanceFades();
    this.resourceGeometryMs = Math.max(
      this.resourceGeometryMs,
      performance.now() - rebuildStarted,
    );
    this.requestRender();
  }
  private markerBucket(point: Point, now: number) {
    const started = this.incomingAt.get(point.id);
    return (
      Number(billboardMarker(point)) +
      (started !== undefined && now - started < 180 ? 2 : 0)
    );
  }
  private residentMarkerBucket(glyph: Glyph) {
    return Number(!("pixelSize" in glyph)) + (this.arrivalGlyphs.has(glyph) ? 2 : 0);
  }
  private playbackMarkerPlan(
    points: Point[], now: number,
  ): "patch" | "order" | "capacity" | "small" {
    // The real 20-event bloom fixture presented fewer updates with resident
    // markers. Small canonical rebuilds avoid that renderer cost; retain
    // incremental installation for larger packets.
    if (points.length < 256) return "small";
    const last = [-1, -1, -1, -1];
    const appended = [false, false, false, false];
    let additions = 0;
    for (const p of points) {
      const bucket = this.markerBucket(p, now);
      const glyph = this.glyphById.get(p.id);
      if (glyph && this.residentMarkerBucket(glyph) === bucket) {
        const slot = this.glyphOrder.get(glyph)!;
        // Appending before a survivor or reversing survivors would change ties
        // between overlapping markers and picks. Use the canonical rebuild.
        if (appended[bucket] || slot <= last[bucket]) return "order";
        last[bucket] = slot;
      } else {
        appended[bucket] = true;
        additions++;
      }
    }
    const allocated =
      this.glyphs.length + this.triangles.length +
      this.arrivingPoints.length + this.arrivingTriangles.length;
    // Cap retained slots relative to this packet, including shrinking/empty
    // windows. Never retain an ever-growing history during long playback.
    const budget = Math.min(
      200000, points.length + Math.max(4096, Math.ceil(points.length / 4)),
    );
    return allocated + additions > budget || (points.length === 0 && allocated > 0)
      ? "capacity"
      : "patch";
  }
  buildGeometryFeatures() {
    this.shapes.removeAll();
    this.geometryStyles.clear();this.geometryFill=undefined;this.geometryBuilds++;
    const segments = this.geometryFeatures.reduce(
      (total, feature) =>
        total +
        feature.shape.lines.reduce(
          (n, line) => n + Math.max(0, line.length - 1),
          0,
        ) +
        feature.shape.polygons.reduce(
          (n, polygon) =>
            n +
            polygon.reduce(
              (count, ring) => count + Math.max(0, ring.length - 1),
              0,
            ),
          0,
        ),
      0,
    );
    this.geometryArcBudget = createArcBudget(segments, this.resourceLimits.arcVertices);
    const polygonInstances: GeometryInstance[] = [];
    const lines = this.shapes.add(new PolylineCollection());
    const vertices = this.shapes.add(new PointPrimitiveCollection());
    let geometryMarkers: BillboardCollection | undefined;
    this.geometrySelectionKey = this.geometryFeatures
      .filter((f) => this.selected.has(f.id))
      .map((f) => f.id)
      .join("|");
    for (const feature of this.geometryFeatures) {
      const baseColor = feature.symbol ? symbolColor(feature.symbol) : this.measurement
        ? Color.fromCssColorString(measurementColor(feature.value, this.measurement))
        : safeColor(feature.entity, this.theme);
      const style={color:baseColor,points:[] as Glyph[],lines:[] as Polyline[],fills:[] as PickId[]};
      this.geometryStyles.set(feature.id,style);
      const color = this.selected.has(feature.id)
          ? this.theme === "light"
            ? Color.fromCssColorString("#7c4b00")
            : Color.fromCssColorString("#ffd27a")
          : baseColor,
        id: PickId = { kind: "geometry", id: feature.id };
      const position = ([lon, lat]: [number, number]) =>
        this.position(lat, lon, feature.time);
      const shape = (feature.symbol ?? 0) >>> 24;
      for (const p of feature.shape.points) {
        if (shape > 1) {
          geometryMarkers ??= this.shapes.add(new BillboardCollection());
          style.points.push(geometryMarkers.add({
            position: position(p), id, color, width: 10, height: 10,
            image: this.styledImage(shape),
          }));
        } else {
          style.points.push(vertices.add({
            position: position(p), id, color, pixelSize: 7,
            outlineColor: this.theme === "light" ? Color.TRANSPARENT : Color.WHITE,
            outlineWidth: this.theme === "light" ? 0 : 1,
          }));
        }
      }
      for (const line of feature.shape.lines)
        if (line.length > 1)
          style.lines.push(lines.add({
            positions:
              this.mode === "globe"
                ? geodesicPositions(
                    line.map(position),
                    200000,
                    this.geometryArcBudget,
                  )
                : line.map(position),
            id,
            width: 2,
            material: Material.fromType("Color", {
              color: color.withAlpha(0.9),
            }),
          }));
      for (const polygon of feature.shape.polygons) {
        if (!polygon[0] || polygon[0].length < 3) continue;
        const hierarchy = new PolygonHierarchy(
          polygon[0].map(position),
          polygon
            .slice(1)
            .filter((r) => r.length >= 3)
            .map((r) => new PolygonHierarchy(r.map(position))),
        );
        const fillId:PickId={...id};style.fills.push(fillId);
        polygonInstances.push(
          new GeometryInstance({
            geometry: new PolygonGeometry({
              polygonHierarchy: hierarchy,
              perPositionHeight: true,
              vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT,
            }),
            id:fillId,
            attributes: {
              color: ColorGeometryInstanceAttribute.fromColor(
                color.withAlpha(this.measurement ? 0.92 : 0.25),
              ),
            },
          }),
        );
        for (const ring of polygon)
          if (ring.length > 1)
            style.lines.push(lines.add({
              positions:
                this.mode === "globe"
                  ? geodesicPositions(
                      ring.map(position),
                      200000,
                      this.geometryArcBudget,
                    )
                  : ring.map(position),
              id,
              width: 2,
              material: Material.fromType("Color", {
                color: color.withAlpha(0.9),
              }),
            }));
      }
    }
    if (polygonInstances.length)
      this.geometryFill=this.shapes.add(
        new Primitive({
          geometryInstances: polygonInstances,
          appearance: new PerInstanceColorAppearance({
            flat: true,
            translucent: true,
            closed: false,
          }),
          asynchronous: false,
          releaseGeometryInstances: true,
        }),
      );
    if (this.geometryArcBudget.coarsened) this.geometryLimited = true;
  }
  setSelection(ids: string[]) {
    const previousSelection = this.selected;
    this.selected = new Set(ids);
    if (this.resident) {
      this.selections.removeAll();
      this.resident.setSelection(ids,Color.fromCssColorString(this.theme === "light" ? "#7c4b00" : "#ffd27a"));
      this.requestRender();return;
    }
    if (this.markersDeferred && (ids.length || !this.displayLayer.replacesEvents)) {
      // Canonical rebuild clears the deferred flag before applying selection.
      this.rebuild(true, undefined, false);
      return;
    }
    // Engine refreshes often publish the same selection. Preserve native GPU
    // resources unless their evidence, style or summary representation changed.
    // A highlighted hex already conveys selection. Outlines for its hidden
    // members can intercept the next cell pick, even after a time filter.
    const cellOnly = !this.display.show_points && this.mode === "map" &&
      this.displayLayer.replacesEvents && !!this.displayLayer.packet?.bins[0]?.cell.hex_id;
    const renderKey = JSON.stringify([
      this.generation,
      ids,
      cellOnly,
      this.display.show_points,
      this.display.point_scale,
      this.display.show_trails,
      this.display.trail_opacity,
      this.displayLayer.replacesEvents,
      this.theme,
    ]);
    if (renderKey === this.selectionRenderKey) return;
    this.selectionRenderKey = renderKey;
    const geometryKey = this.geometryFeatures
      .filter((f) => this.selected.has(f.id))
      .map((f) => f.id)
      .join("|");
    if (this.shapes && geometryKey !== this.geometrySelectionKey) {
      if(this.geometryFill && !this.geometryFill.ready) this.buildGeometryFeatures();
      else {
        this.geometrySelectionKey=geometryKey;
        for(const id of new Set([...previousSelection,...this.selected])) {
          if(previousSelection.has(id)===this.selected.has(id)) continue;
          const style=this.geometryStyles.get(id);if(!style) continue;
          const color=this.selected.has(id) ? Color.fromCssColorString(this.theme==="light" ? "#7c4b00" : "#ffd27a") : style.color;
          for(const point of style.points)point.color=color;
          for(const line of style.lines)line.material.uniforms.color=color.withAlpha(.9);
          for(const fill of style.fills) {
            const attributes=this.geometryFill?.getGeometryInstanceAttributes(fill);
            if(attributes) attributes.color=ColorGeometryInstanceAttribute.toValue(color.withAlpha(this.measurement ? .92 : .25));
          }
          this.geometryStyleUpdates++;
        }
      }
    }
    if (!this.selections) return;
    this.selections.removeAll();
    const visibilityKey = JSON.stringify([
      this.generation,
      this.display.show_points,
      this.displayLayer.replacesEvents,
    ]);
    const updateVisibility = (id: string) => {
      const glyph = this.glyphById.get(id);
      if (glyph)
        glyph.show =
          this.display.show_points &&
          (!!this.pointById.get(id)?.inferred ||
            !this.displayLayer.replacesEvents ||
            this.selected.has(id));
    };
    if (visibilityKey !== this.glyphVisibilityKey) {
      for (const id of this.glyphById.keys()) updateVisibility(id);
      this.glyphVisibilityKey = visibilityKey;
    } else if (this.displayLayer.replacesEvents) {
      // Summary mode reserves exact markers only for selected evidence. Patch
      // that small union instead of scanning every event on each pick.
      for (const id of previousSelection) updateVisibility(id);
      for (const id of this.selected) updateVisibility(id);
    }
    // Preserve the former packet-order overlay/pick ties while looking up only
    // selected glyphs. Selection request order must not change coincident picks.
    const selectedIds = cellOnly ? [] : [...this.selected].filter((id) =>
      this.glyphById.has(id),
    );
    selectedIds.sort(
      (a, b) =>
        this.glyphOrder.get(this.glyphById.get(a)!)! -
        this.glyphOrder.get(this.glyphById.get(b)!)!,
    );
    for (const id of selectedIds) {
      const glyph = this.glyphById.get(id)!;
      const point = this.pointById.get(id);
      this.selections.add({
        position: glyph.position,
        id: { kind: "event", id },
        // A one-pixel edge hugs the marker instead of a large halo.
        pixelSize:
          (point && billboardMarker(point) ? 11 : 8) *
            this.display.point_scale +
          2,
        color: Color.TRANSPARENT,
        outlineColor:
          this.theme === "light"
            ? Color.fromCssColorString("#7c4b00")
            : Color.fromCssColorString("#ffd27a"),
        outlineWidth: 1,
      });
    }
    this.rebuildStems();
    this.requestRender();
  }
  private rebuildStems() {
    // Selection does not change stem positions. Style changes only update the
    // shared material/show flag, leaving Cesium's vertex buffers resident.
    if (this.stemGeneration !== this.generation) {
      if (this.stemsPrimitive)
        this.scene.primitives.remove(this.stemsPrimitive);
      this.stemsPrimitive = undefined;
      this.stemMaterial = undefined;
      this.stemSegments = 0;
      this.stemGeneration = this.generation;
    }
    const show =
      (this.mode === "space-time" ||
        (this.mode === "globe" && (this.globeTime || this.globeAltitude))) &&
      this.display.show_trails &&
      this.display.trail_opacity > 0;
    if (this.stemsPrimitive) this.stemsPrimitive.show = show;
    if (!show) return;
    const color = (
      this.theme === "light"
        ? Color.fromCssColorString("#627b8f")
        : Color.fromCssColorString("#97b7c7")
    ).withAlpha(
      (this.theme === "light" ? 0.4 : 0.15) * this.display.trail_opacity,
    );
    // Match the original normalized-byte vertex color, including alpha. The
    // uniform must not subtly brighten stems by introducing extra precision.
    const rgba = ColorGeometryInstanceAttribute.toValue(color);
    const uniformColor = Color.fromBytes(rgba[0], rgba[1], rgba[2], rgba[3]);
    if (this.stemMaterial) {
      this.stemMaterial.uniforms.color = uniformColor;
      return;
    }
    const coordinateStart = performance.now();
    const count = this.renderPoints.reduce(
      (n, p) => n + Number(!p.inferred),
      0,
    );
    if (!count) return;
    const values = new Float64Array(count * 6);
    let offset = 0;
    for (const p of this.renderPoints) {
      if (p.inferred) continue;
      const ground = this.groundPosition(p.lat, p.lon),
        event = this.trackEventPosition(p);
      values[offset++] = ground.x;
      values[offset++] = ground.y;
      values[offset++] = ground.z;
      values[offset++] = event.x;
      values[offset++] = event.y;
      values[offset++] = event.z;
    }
    this.recordTrackCpu("stemCoordinates", coordinateStart);
    const constructionStart = performance.now();
    const material = Material.fromType("Color", { color: uniformColor });
    this.stemsPrimitive = this.addFlatLines(values, material);
    this.stemMaterial = material;
    this.stemSegments = count;
    this.stemGeometryBuilds++;
    this.recordTrackCpu("stemConstruction", constructionStart);
  }
  setFocus(fraction: number) {
    this.focusFraction = Math.max(0, Math.min(1, fraction));
    this.gis?.setTime(this.lo + (this.hi - this.lo) * this.focusFraction);
    if (!this.focusLines) return;
    if (this.mode === "space-time" && !this.physicalAltitude && this.axisFrame?.span) {
      const frame=this.axisFrame, b=this.sceneBounds();
      const t=this.lo+(this.hi-this.lo)*this.focusFraction;
      const height=frame.base+timeElevationFraction(t,this.lo,this.hi)*frame.span;
      const projected=[frame.lon,frame.lon+(b[2]-b[0])*.025].map(lon=>Cartesian3.fromDegrees(lon,frame.lat,height));
      const color = (
        this.theme === "light"
          ? Color.fromCssColorString("#7c4b00")
          : Color.fromCssColorString("#ffd27a")
      ).withAlpha(0.8);
      this.focusLines.show = height <= frame.top + 1e-6;
      // Playback moves one existing line; recreating its material every frame
      // causes unnecessary collection and shader bookkeeping.
      if (this.focusLines.length) {
        const line = this.focusLines.get(0);
        line.positions = projected;
        line.material.uniforms.color = color;
      } else
        this.focusLines.add({
          positions: projected,
          width: 2,
          material: Material.fromType("Color", { color }),
        });
    } else this.focusLines.removeAll();
    this.requestRender();
  }
  async setTerrain(
    data: Terrain | null,
    accept = () => true,
    source?: TerrainTileSource,
  ) {
    await this.ready;
    if (!accept() || this.disposed) return false;
    const providerChanges = this.resources.status.terrainProviderChanges;
    await this.resources.setTerrain(data, this.exaggeration, accept, source);
    if (!accept() || this.disposed) return false;
    this.terrain = data;
    this.terrainSource = data ? source : undefined;
    this.terrainGeneration++;
    if ((this.resident || this.pendingResident) && source && providerChanges === this.resources.status.terrainProviderChanges) {
      this.requestRender(); return true;
    }
    this.rebuild(true);
    return true;
  }
  clearRasters() {
    this.lastRaster = undefined;
    this.resources?.clearRasters();
    this.requestRender();
  }
  setReferenceVisible(visible: boolean) {
    this.referenceVisible = visible;
    if (!this.resources || !this.viewer || this.disposed) return;
    this.resources.setReferenceVisible(visible);
    applySceneAppearance(this.scene, this.theme, visible);
    // Keep imagery, terrain and geographic navigation on the same surface.
    // Only the reference image/base color becomes transparent.
    this.scene.globe.translucency.enabled = !visible;
    this.requestRender();
  }
  async setBasemap(mode: "streets" | "none") {
    this.basemap = mode;
    await this.ready;
    await this.resources.setBasemap(mode);
  }
  async setRasters(data: Raster, accept = () => true) {
    await this.ready;
    if (!accept() || this.disposed) return false;
    const installed = await this.resources.setRasters(data, accept);
    if (installed && accept()) this.lastRaster = data;
    return installed;
  }
  setPlaybackFade(value: boolean | number) {
    const amount = fadeAmount(value);
    if (this.playbackFadeAmount === amount && this.playbackFade === (amount > 0)) return;
    const wasEnabled = this.playbackFade;
    this.playbackFadeAmount = amount;
    this.fadeDepartureMs = departureDuration(amount);
    this.playbackFade = amount > 0;
    if (!this.playbackFade || !wasEnabled) this.stopFades();
    else if (this.viewer) this.pruneFades(performance.now());
    if (this.viewer) this.requestRender();
  }
  setPlayback(active: boolean) {
    this.idleUpdates?.wake();
    this.resourceActiveLast = 0;
    this.playback =
      active && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.clusterCost = 0;
    this.stagedClusterPlayback = false;
    this.displayLayer.setPlayback(this.playback);
    if (!this.playback) {
      if(this.resident) { this.stopFades();this.requestRender();return; }
      const consolidate =
        this.playbackMarkersDirty ||
        this.arrivingPoints?.length || this.arrivingTriangles?.length;
      this.stopFades();
      // Return opaque glyphs to canonical packet order when playback/scrubbing
      // stops, including depth ties between coincident records in map/globe.
      if (consolidate) this.rebuild(true);
    }
  }
  showCredits() {
    const link = document.querySelector<HTMLElement>(
      "#cesium-credits .cesium-credit-expand-link",
    );
    if (!link || link.getAttribute("aria-expanded") === "true") return;
    const previousFocus = document.activeElement;
    // Cesium returns focus to its own link. Restore it to the app control
    // instead because the built-in link is hidden.
    const observer = new MutationObserver(() => {
      if (link.getAttribute("aria-expanded") === "true") return;
      observer.disconnect();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus({ preventScroll: true });
    });
    observer.observe(link, { attributeFilter: ["aria-expanded"] });
    link.click();
  }
  private addFadeTrails(points: Point[], started: number) {
    if (!this.resourceLimits.fadeSegments) return;
    if (
      !this.display.show_trails ||
      this.display.trail_opacity <= 0 ||
      (this.mode !== "space-time" && !(this.mode === "globe" && (this.globeTime || this.globeAltitude)))
    )
      return;
    const positions: number[] = [],
      ids = new Set<string>();
    for (const p of points) {
      if (p.inferred) continue;
      const ground = this.groundPosition(p.lat, p.lon),
        event = this.pos(p);
      positions.push(ground.x, ground.y, ground.z, event.x, event.y, event.z);
      ids.add(p.id);
    }
    if (!positions.length) return;
    const values = new Float64Array(positions);
    const color = (
      this.theme === "light"
        ? Color.fromCssColorString("#627b8f")
        : Color.fromCssColorString("#97b7c7")
    ).withAlpha(
      (this.theme === "light" ? 0.4 : 0.15) * this.display.trail_opacity,
    );
    this.addFadeLines(values, color, ids, started, "stems");
  }
  private addFadeTracks(
    previous: Map<string, Point>,
    departed: Set<string>,
    started: number,
    priorOrder?: Point[],
    priorEdges?: [number, number][],
  ) {
    if (!this.resourceLimits.fadeSegments) return;
    const streams = [] as ("tracks" | "trails")[];
    if (this.display.show_tracks && this.display.track_opacity > 0)
      streams.push("tracks");
    if (this.display.show_trails && this.display.trail_opacity > 0)
      streams.push("trails");
    if (!streams.length) return;
    // A staged cluster packet keeps the original validated index. Its
    // generation-matched order already contains the same unique points.
    const samePacket = previous === this.pointById && previous.size === this.renderPoints.length;
    const ordered = priorOrder?.length === previous.size &&
      (samePacket || priorOrder.every(p => previous.get(p.id) === p))
      ? priorOrder
      : orderedTrails([...previous.values()]);
    const sorted = ordered.length <= this.resourceLimits.fadeSegments
      ? ordered : ordered.slice(0, this.resourceLimits.fadeSegments);
    // Reuse the exact visible simplification when fading the same full sample.
    const edges = priorEdges && ordered === priorOrder && sorted.length === ordered.length
      ? priorEdges : trailEdges(
      sorted,
      this.trailProjector(sorted, false),
      this.selected,
      this.display.trail_pixels,
      this.display.trail_gap_minutes,
    );
    const groups = new Map<
      number,
      { edges: [Point, Point][]; ids: Set<string> }
    >();
    for (const [a, b] of edges) {
      const p = sorted[a],
        q = sorted[b];
      if (!departed.has(p.id) && !departed.has(q.id)) continue;
      let group = groups.get(p.entity);
      if (!group) {
        group = { edges: [], ids: new Set() };
        groups.set(p.entity, group);
      }
      group.edges.push([p, q]);
      if (departed.has(p.id)) group.ids.add(p.id);
      if (departed.has(q.id)) group.ids.add(q.id);
    }
    // Crowded history uses one neutral batch per stream, rather than a new
    // draw primitive for every departing entity. Live entity colors stay exact.
    if (groups.size > 32) {
      const merged: { edges: [Point, Point][]; ids: Set<string> } = {
        edges: [],
        ids: new Set(),
      };
      for (const group of groups.values()) {
        for (const edge of group.edges) merged.edges.push(edge);
        for (const id of group.ids) merged.ids.add(id);
      }
      groups.clear();
      groups.set(-1, merged);
    }
    const budget = createArcBudget(edges.length * streams.length, Math.min(100000, this.resourceLimits.arcVertices));
    // On a flat map both streams use the same ground coordinates. Keep the
    // exact positions the user saw when fading a matching simplified chain.
    const flat = this.mode === "map" && !this.physicalAltitude;
    const positionsByPoint = new Map<Point, Cartesian3>();
    if (flat && edges === priorEdges) {
      for (const batch of this.trailBatches) {
        if (!batch.ready || positionsByPoint.has(batch.points[0])) continue;
        const path = batch.line.positions;
        if (path.length !== batch.points.length) continue;
        batch.points.forEach((p, i) => positionsByPoint.set(p, path[i]));
      }
    }
    for (const [entity, group] of groups) {
      let flatLines: Float64Array | undefined;
      if (flat) {
        flatLines = new Float64Array(group.edges.length * 6);
        let offset = 0;
        for (const edge of group.edges) {
          for (const p of edge) {
            const point = positionsByPoint.get(p) || this.pos(p);
            flatLines[offset++] = point.x;
            flatLines[offset++] = point.y;
            flatLines[offset++] = point.z;
          }
        }
      }
      for (const kind of streams) {
        let values = flatLines;
        if (!values) {
          const positions: number[] = [];
          for (const [p, q] of group.edges) {
            const ends =
              kind === "tracks"
                ? [this.pos(p), this.pos(q)]
                : [
                    this.groundPosition(p.lat, p.lon),
                    this.groundPosition(q.lat, q.lon),
                  ];
            const path =
              this.mode === "globe"
                ? geodesicPositions(ends, 200000, budget)
                : ends;
            for (let i = 1; i < path.length; i++)
              positions.push(
                path[i - 1].x,
                path[i - 1].y,
                path[i - 1].z,
                path[i].x,
                path[i].y,
                path[i].z,
              );
          }
          values = new Float64Array(positions);
        } else if (kind !== streams[0]) {
          // Cesium takes ownership of the geometry's mutable typed array.
          values = values.slice();
        }
        if (!values.length) continue;
        const color = (
          entity === -1
            ? Color.fromCssColorString(
                this.theme === "light" ? "#627b8f" : "#97b7c7",
              )
            : safeColor(this.names[entity] || String(entity), this.theme)
        ).withAlpha(
          kind === "tracks"
            ? 0.78 * this.display.track_opacity
            : 0.55 * this.display.trail_opacity,
        );
        this.addFadeLines(
          values,
          color,
          group.ids,
          started,
          kind,
        );
      }
    }
  }
  private addFlatLines(values: Float64Array, material: Material): Primitive {
    return this.scene.primitives.add(
      new Primitive({
        geometryInstances: new GeometryInstance({
          geometry: flatLineGeometry(values),
        }),
        appearance: new MaterialAppearance({
          material,
          flat: true,
          translucent: true,
          materialSupport: MaterialAppearance.MaterialSupport.BASIC,
          vertexShaderSource: flatLineVertexShader,
        }),
        asynchronous: false,
        allowPicking: false,
      }),
    );
  }
  private addFadeLines(
    values: Float64Array,
    color: Color,
    ids: Set<string>,
    started: number,
    kind: "stems" | "tracks" | "trails",
  ) {
    if (!values.length || !this.resourceLimits.fadeSegments) return;
    const material = Material.fromType("Color", { color });
    const primitive = this.addFlatLines(values, material);
    // One uniform per departure packet, rather than rebuilding line geometry
    // or updating every stem on every animation frame.
    this.fadeTrails.push({
      primitive,
      material,
      started,
      alpha: color.alpha,
      ids,
      segments: values.length / 6,
      kind,
    });
  }
  private pruneFades(now: number, current?: Pick<Set<string>, "has">) {
    const excess = Math.max(0, this.outgoing.length - this.resourceLimits.afterimages);
    this.outgoing = this.outgoing.filter((entry, index) => {
      if (
        index >= excess &&
        now - entry.started < this.fadeDepartureMs &&
        !current?.has(entry.id)
      )
        return true;
      if (entry.billboard) this.fadingTriangles.remove(entry.glyph as Billboard);
      else this.fading.remove(entry.glyph as PointPrimitive);
      return false;
    });
    let segments = this.fadeTrails.reduce(
      (n, cohort) => n + cohort.segments,
      0,
    );
    const excessBatches = Math.max(0, this.fadeTrails.length - this.resourceLimits.fadeCohorts);
    this.fadeTrails = this.fadeTrails.filter((cohort, index) => {
      let reentered = false;
      if (current) {
        for (const id of cohort.ids) {
          if (current.has(id)) { reentered = true; break; }
        }
      }
      if (
        index >= excessBatches &&
        now - cohort.started < this.fadeDepartureMs &&
        !reentered &&
        segments <= this.resourceLimits.fadeSegments
      )
        return true;
      segments -= cohort.segments;
      this.scene.primitives.remove(cohort.primitive);
      return false;
    });
  }
  private advanceFades() {
    if (this.fadeFrame) return;
    const outlineAlpha = eventCircleOutline(this.theme).color.alpha;
    const frame = (now: number) => {
      this.fadeFrame = 0;
      if (this.disposed) return;
      let active = false;
      for (const glyph of this.incoming) {
        const f = Math.min(1, (now - this.glyphStarted.get(glyph)!) / 180);
        const c = Color.clone(glyph.color);
        c.alpha = f * f * (3 - 2 * f);
        glyph.color = c;
        active ||= f < 1;
      }
      this.pruneFades(now);
      for (const { glyph, alpha, started } of this.outgoing) {
        const f = Math.min(1, (now - started) / this.fadeDepartureMs);
        const c = Color.clone(glyph.color);
        c.alpha = alpha * (1 - f * f * (3 - 2 * f));
        glyph.color = c;
        if ("outlineColor" in glyph) {
          const outline = Color.clone((glyph as PointPrimitive).outlineColor);
          outline.alpha = outlineAlpha * (1 - f * f * (3 - 2 * f));
          (glyph as PointPrimitive).outlineColor = outline;
        }
      }
      for (const cohort of this.fadeTrails) {
        const f = Math.min(1, (now - cohort.started) / this.fadeDepartureMs);
        cohort.material.uniforms.color.alpha =
          cohort.alpha * (1 - f * f * (3 - 2 * f));
      }
      this.requestRender();
      if (active || this.outgoing.length || this.fadeTrails.length)
        this.fadeFrame = requestAnimationFrame(frame);
      else {
        this.incoming = [];
        this.incomingAt.clear();
      }
    };
    this.fadeFrame = requestAnimationFrame(frame);
  }
  private stopFades() {
    cancelAnimationFrame(this.fadeFrame);
    this.fadeFrame = 0;
    for (const glyph of this.incoming) {
      const c = Color.clone(glyph.color);
      c.alpha = 1;
      glyph.color = c;
    }
    this.incoming = [];
    this.incomingAt.clear();
    this.outgoing = [];
    this.fading?.removeAll();
    this.fadingTriangles?.removeAll();
    for (const cohort of this.fadeTrails)
      this.scene.primitives.remove(cohort.primitive);
    this.fadeTrails = [];
  }
  private sceneBounds(): Bounds {
    return this.mode === "space-time"
      ? this.spaceTimeFloor || this.bounds
      : this.bounds;
  }
  private updateSpaceTimeFloor() {
    if (
      this.mode !== "space-time" ||
      this.scene.mode !== SceneMode.COLUMBUS_VIEW
    ) {
      this.spaceTimeFloor = null;
      return false;
    }
    const width = this.host.clientWidth,
      height = this.host.clientHeight;
    const ray = this.camera.getPickRay(new Cartesian2(width / 2, height / 2));
    const level = this.centerGroundHeight();
    if (!ray || Math.abs(ray.direction.x) < 1e-12) return false;
    const distance = (level - ray.origin.x) / ray.direction.x;
    if (distance <= 0) return false;
    const focus = new Cartesian3(
      level,
      ray.origin.y + ray.direction.y * distance,
      ray.origin.z + ray.direction.z * distance,
    );
    // Size the floor in a fixed north-facing, 48-degree reference view. Using
    // the live view refits its aspect and extent on every orbit frame, making
    // the map shift. Only focus, range and viewport size
    // affect this reference; rotation leaves the geographic rectangle intact.
    const tilt = CesiumMath.toRadians(48);
    const direction = new Cartesian3(-Math.cos(tilt), 0, Math.sin(tilt));
    const right = new Cartesian3(0, 1, 0);
    const up = Cartesian3.cross(right, direction, new Cartesian3());
    const position = Cartesian3.subtract(
      focus,
      Cartesian3.multiplyByScalar(
        direction,
        Cartesian3.distance(this.camera.positionWC, focus),
        new Cartesian3(),
      ),
      new Cartesian3(),
    );
    const view = Matrix4.computeView(
      position,
      direction,
      up,
      right,
      new Matrix4(),
    );
    const projection = this.scene.mapProjection;
    const sw = projection.project(Cartographic.fromDegrees(-180, -90));
    const ne = projection.project(Cartographic.fromDegrees(180, 90));
    const matrix = Matrix4.multiply(
      this.camera.frustum.projectionMatrix,
      view,
      new Matrix4(),
    );
    const padding = spaceTimePadding(width, height);
    // Build the reference ray directly. Inverting the full clip matrix here
    // amplifies near/far-plane roundoff and can rebuild axes while stationary.
    const projectionMatrix = this.camera.frustum.projectionMatrix;
    const x =
      ((padding.left - padding.right) / width + projectionMatrix[8]) /
      projectionMatrix[0];
    const y =
      ((padding.bottom - padding.top) / height + projectionMatrix[9]) /
      projectionMatrix[5];
    const insetDirection = Cartesian3.add(
      direction,
      Cartesian3.add(
        Cartesian3.multiplyByScalar(right, x, new Cartesian3()),
        Cartesian3.multiplyByScalar(up, y, new Cartesian3()),
        new Cartesian3(),
      ),
      new Cartesian3(),
    );
    const t = (level - position.x) / insetDirection.x;
    const center: [number, number] = [
      position.y + insetDirection.y * t,
      position.z + insetDirection.z * t,
    ];
    const floor = groundWindow(
      Matrix4.toArray(matrix),
      center,
      level,
      [width, height],
      [sw.x, sw.y, ne.x, ne.y],
    );
    if (!floor) return false;
    const low = projection.unproject(new Cartesian3(floor[0], floor[1], 0));
    const high = projection.unproject(new Cartesian3(floor[2], floor[3], 0));
    const next: Bounds = [
      CesiumMath.toDegrees(low.longitude),
      CesiumMath.toDegrees(low.latitude),
      CesiumMath.toDegrees(high.longitude),
      CesiumMath.toDegrees(high.latitude),
    ];
    if (this.spaceTimeFloor?.every((v, i) => Math.abs(v - next[i]) < 1e-10))
      return false;
    this.spaceTimeFloor = next;
    return true;
  }
  setTimeControls(
    _legacyShown: boolean,
    anchor: [number, number] | null = this.timeAxisAnchor,
  ) {
    this.timeAxisAnchor = anchor ? [...anchor] : null;
    this.updateAxes();
    this.requestRender();
  }
  private updateAxes() {
    if (!this.axes) return;
    this.axes.removeAll();
    this.axisLabels.removeAll();
    this.axisHandle.removeAll();
    this.axisHandle.show = false;
    this.handles.show = false;
    // Time is labelled once in the fixed-width UTC rail. Physical altitude
    // retains its distinct metre axis; it must never be labelled as a date.
    if (this.mode !== "space-time" || !this.physicalAltitude) {
      this.handles.removeAll();
      this.axisFrame = undefined;
      this.setFocus(this.focusFraction);
      return;
    }
    const [w, , , n] = this.sceneBounds();
    const summary = this.altitudeSummary();
    const base = Math.min(0, summary.minimum);
    const sourceTop = Math.max(base + 1, summary.maximum);
    // Crop the annotation to the visible elevation range when zoomed below
    // the full Time column. Source time/altitude positions are never shifted.
    const top =
      this.scene.mode === SceneMode.COLUMBUS_VIEW
        ? Math.max(
            base,
            Math.min(
              sourceTop,
              this.camera.positionWC.x -
                Math.max(1, (this.camera.positionWC.x - base) * 0.15),
            ),
          )
        : sourceTop;
    const width = this.host.clientWidth,
      height = this.host.clientHeight;
    const clamp = (v: number, lo: number, hi: number) =>
      Math.max(lo, Math.min(hi, v));
    const target = new Cartesian2(
      clamp(
        this.timeAxisAnchor
          ? this.timeAxisAnchor[0] * width
          : Math.min(190, width * 0.45),
        24,
        Math.max(24, width - 24),
      ),
      clamp(
        this.timeAxisAnchor
          ? this.timeAxisAnchor[1] * height
          : Math.max(90, height * 0.14),
        32,
        Math.max(32, height - 32),
      ),
    );
    let lon = w,
      lat = n;
    if (this.scene.mode === SceneMode.COLUMBUS_VIEW) {
      for (let step = 0; step <= 20; step++) {
        const candidate = new Cartesian2(
          target.x,
          target.y + ((height - 32 - target.y) * step) / 20,
        );
        const ray = this.camera.getPickRay(candidate);
        if (!ray || Math.abs(ray.direction.x) < 1e-12) continue;
        const distance = (top - ray.origin.x) / ray.direction.x;
        if (distance <= 0) continue;
        const location = this.scene.mapProjection.unproject(
          new Cartesian3(
            ray.origin.y + ray.direction.y * distance,
            ray.origin.z + ray.direction.z * distance,
            top,
          ),
        );
        if (
          Math.abs(location.longitude) > Math.PI ||
          Math.abs(location.latitude) > Math.PI / 2
        )
          continue;
        lon = CesiumMath.toDegrees(location.longitude);
        lat = CesiumMath.toDegrees(location.latitude);
        break;
      }
    }
    this.axisFrame = {lon,lat,base,span:sourceTop-base,top};
    const position = (fraction: number) =>
      Cartesian3.fromDegrees(lon, lat, top + (base - top) * fraction);
    const color =
      this.theme === "light"
        ? Color.fromCssColorString("#3a5264").withAlpha(0.38)
        : Color.fromCssColorString("#acc8db").withAlpha(0.28);
    const line = (positions: Cartesian3[]) =>
      this.axes.add({
        positions,
        width: 1,
        material: Material.fromType("Color", { color }),
      });
    line([position(0), position(1)]);
    const first = this.project(position(0)),
      last = this.project(position(1));
    const count =
      first && last && Math.hypot(first.x - last.x, first.y - last.y) > 140
        ? 4
        : 1;
    for (let i = 1; i <= count; i++) {
      const fraction = i / count;
      const meters = top + (base - top) * fraction;
      this.label(
        `${Math.abs(meters) >= 1000 ? (meters / 1000).toFixed(1) + " km" : meters.toFixed(Math.abs(meters) < 10 ? 1 : 0) + " m"}`,
        position(fraction),
        "altitude-label",
      );
    }
    if (top > base) {
      this.label(
        "ALTITUDE / m",
        position(0),
        "axis-title",
        new Cartesian2(-14, -22),
      );

    }
    this.setFocus(this.focusFraction);
  }
  label(
    text: string,
    position: Cartesian3,
    kind = "axis-label",
    offset = new Cartesian2(-10, 0),
  ) {
    const font =
      kind === "axis-title" ? "bold 12px system-ui" : "11px system-ui";
    this.axisTextMeasure ??= document.createElement("canvas").getContext("2d");
    if (this.axisTextMeasure) this.axisTextMeasure.font = font;
    const lines = text.split("\n");
    const measured =
      Math.max(
        ...lines.map(
          (line) =>
            this.axisTextMeasure?.measureText(line).width ?? line.length * 8,
        ),
      ) + 12;
    const scale = Math.min(
      1,
      Math.max(1, this.host.clientWidth - 24) / measured,
    );
    const labelWidth = measured * scale,
      labelHeight = (lines.length * 18 + 8) * scale;
    const pixel = this.project(position);
    if (pixel) {
      const right = Math.max(
        labelWidth + 8,
        Math.min(this.host.clientWidth - 8, pixel.x + offset.x),
      );
      const y = Math.max(
        labelHeight / 2 + 8,
        Math.min(
          this.host.clientHeight - labelHeight / 2 - 8,
          pixel.y + offset.y,
        ),
      );
      offset = new Cartesian2(right - pixel.x, y - pixel.y);
    }
    return this.axisLabels.add({
      text,
      position,
      font,
      scale,
      fillColor:
        this.theme === "light"
          ? Color.fromCssColorString("#203545")
          : Color.fromCssColorString("#e4effa"),
      outlineColor:
        this.theme === "light"
          ? Color.WHITE.withAlpha(0.9)
          : Color.BLACK.withAlpha(0.9),
      outlineWidth: 0,
      style: LabelStyle.FILL,
      showBackground: true,
      backgroundColor:
        this.theme === "light"
          ? Color.fromCssColorString("#f8fbfd").withAlpha(0.95)
          : Color.fromCssColorString("#13212d").withAlpha(0.92),
      backgroundPadding: new Cartesian2(5, 3),
      horizontalOrigin: HorizontalOrigin.RIGHT,
      verticalOrigin: VerticalOrigin.CENTER,
      pixelOffset: offset,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });
  }
  private trailPose() {
    const key = JSON.stringify([
      this.generation,
      Matrix4.toArray(this.camera.frustum.projectionMatrix),
      this.host.clientWidth,
      this.host.clientHeight,
      [...this.selected],
      this.display.trail_pixels,
      this.display.trail_gap_minutes,
      this.theme,
    ]);
    const matrix = Matrix4.toArray(this.camera.viewMatrix);
    // Cesium renormalizes a stationary camera, introducing ~1e-14 rotation and
    // sub-micrometer translation drift. Compare against the last built pose so
    // these roundoff changes do not reproject 100k records on every refresh.
    // Real movement accumulates against that pose; clipping projection stays exact.
    const sameCamera = this.trailViewMatrix?.every(
      (value, i) =>
        Math.abs(value - matrix[i]) <= (i >= 12 && i <= 14 ? 1e-5 : 1e-12),
    );
    return { key, matrix, sameCamera, matches: sameCamera && key === this.trailRenderKey };
  }

  private trailProjector(points: Point[], current: boolean): (i: number) => [number, number, number] {
    const flat = this.mapProjector();
    return i => {
      const point = points[i];
      const xy = flat?.(point.lon, point.lat);
      if (xy) return [xy.x, xy.y, 0];
      const pixel = this.project(current ? this.trackEventPosition(point) : this.pos(point));
      return pixel ? [pixel.x, pixel.y, 0] : [0, 0, 2];
    };
  }

  /** Equivalent of Cesium's centered 2D window transform for a whole packet.
   * SceneTransforms maps a geographic point to (0, longitude * R, latitude * R).
   * Use its full implementation when a viewport straddles the map seam. */
  mapProjector() {
    if (this.mode !== "map" || this.scene.mode !== SceneMode.SCENE2D ||
        !(this.scene.mapProjection instanceof GeographicProjection)) return;
    const camera = this.camera;
    const projection = camera.frustum.projectionMatrix;
    const x = camera.positionWC.y;
    const radius = Ellipsoid.WGS84.maximumRadius;
    const seam = (Math.sign(x) * Math.PI * radius - x) * projection[0] + projection[12];
    if (x !== 0 && Math.abs(seam) <= 1) return;
    const matrix = Matrix4.multiply(projection, camera.viewMatrix, new Matrix4());
    const w = this.viewer.canvas.clientWidth / 2, h = this.viewer.canvas.clientHeight / 2;
    const scale = radius * Math.PI / 180;
    return (lon: number, lat: number) => {
      if (Math.abs(lon) >= 180 || Math.abs(lat) >= 90) return;
      const y = lon * scale, z = lat * scale;
      return {
        x: w * (matrix[4] * y + matrix[8] * z + matrix[12] + 1),
        y: h * (1 - matrix[5] * y - matrix[9] * z - matrix[13]),
      };
    };
  }

  rebuildTrails(prepared?: ClusterTrails) {
    if (this.resident) return;
    if (!this.trails || this.disposed) return;
    const mask =
      Number(this.display.show_tracks && this.display.track_opacity > 0) |
      (Number(this.display.show_trails && this.display.trail_opacity > 0) << 1);
    // Simplification depends on the actual camera, viewport, selected anchors
    // and data generation. A repeated refresh with identical inputs is a no-op.
    const { key, matrix, sameCamera } = this.trailPose();
    // Hidden globe streams still affect Cesium command bounds/depth sorting,
    // and curved streams share an interpolation budget. Rebuild when switching
    // individual globe layers so appearance and curve detail stay unchanged.
    const rebuildGlobeStreams = this.mode === "globe" && mask !== 0 &&
      mask !== this.trailGeometryMask;
    if (
      key === this.trailRenderKey &&
      sameCamera &&
      (this.trailGeometryReady || mask === 0) &&
      !rebuildGlobeStreams
    ) {
      this.styleTrails(mask);
      return;
    }
    if (rebuildGlobeStreams && this.trailGeometryReady && key === this.trailRenderKey && sameCamera)
      this.trailGlobeStreamRebuilds++;
    this.trailRenderKey = key;
    this.trailViewMatrix = matrix;
    const prior = prepared && mask === this.trailGeometryMask ? this.trailBatches : undefined;
    if (!prior) this.trails.removeAll();
    this.trailBatches = [];
    this.mapTrailEdges = undefined;
    this.trailGeometryReady = false;
    this.trailGeometryLimited = false;
    this.trailStyleKey = "";
    this.trailInputEdges = 0;
    this.trailOutputEdges = 0;
    this.trailArcBudget = createArcBudget(0);
    this.trailsLimited = false;
    if (mask === 0) {
      this.releaseEmptyTrails();
      return;
    }
    this.trailGeometryBuilds++;
    // Camera and selection changes need fresh simplification, but
    // entity/time/ID ordering is invariant until the event generation changes.
    if (this.trailOrderGeneration !== this.generation) {
      const orderingStart = performance.now();
      this.trailOrder = prepared?.sorted ?? orderedTrails(this.renderPoints);
      if (this.trailOrder.length > 100000) this.trailOrder.length = 100000;
      this.trailOrderGeneration = this.generation;
      this.trailSorts++;
      this.recordTrackCpu("ordering", orderingStart);
    }
    const sorted = this.trailOrder;
    if (this.renderPoints.length > 100000) this.trailsLimited = true;
    // Equal entities are adjacent in track order.
    for (let i = 1; i < sorted.length; i++)
      if (sorted[i - 1].entity === sorted[i].entity) this.trailInputEdges++;
    const projectionStart = performance.now();
    const edges = prepared?.edges ?? trailEdges(
      sorted,
      this.trailProjector(sorted, true),
      this.selected,
      this.display.trail_pixels,
      this.display.trail_gap_minutes,
    );
    this.recordTrackCpu("projectionSimplification", projectionStart);
    this.mapTrailEdges = this.mode === "map" ? edges : undefined;
    this.trailOutputEdges = edges.length;
    const runsStart = performance.now();
    // One polyline per contiguous entity chain, rather than one draw object per edge.
    const runs: { entity: number; points: Point[] }[] = [];
    let last = -1;
    for (const [a, b] of edges) {
      if (runs.length && last === a)
        runs[runs.length - 1].points.push(sorted[b]);
      else
        runs.push({ entity: sorted[a].entity, points: [sorted[a], sorted[b]] });
      last = b;
    }
    // Staged flat maps preserve the interleaved track/trail order. Reuse
    // the collection only when each run still has the same two slots.
    const reuse = prior?.length === runs.length * 2;
    if (!runs.length) this.releaseEmptyTrails();
    else if (prior && !reuse) this.trails.removeAll();
    const streams =
      Number(this.display.show_tracks && this.display.track_opacity > 0) +
      Number(this.display.show_trails && this.display.trail_opacity > 0);
    this.trailArcBudget = createArcBudget(
      runs.reduce(
        (n, run) => n + Math.max(0, run.points.length - 1) * streams,
        0,
      ),
      this.resourceLimits.arcVertices,
    );
    this.recordTrackCpu("runs", runsStart);
    for (const run of runs) {
      const color = safeColor(
        this.names[run.entity] || String(run.entity),
        this.theme,
      );
      for (const kind of ["tracks", "trails"] as const) {
        const active = (mask & (kind === "tracks" ? 1 : 2)) !== 0;
        // Empty placeholders preserve the original interleaved draw order.
        // Hidden streams allocate positions lazily, at most once per geometry.
        let positions: Cartesian3[] = [];
        if (active) {
          const conversionStart = performance.now();
          positions = run.points.map((p) =>
            kind === "tracks"
              ? this.trackEventPosition(p, true)
              : this.groundPosition(p.lat, p.lon),
          );
          if (this.mode === "globe")
            positions = geodesicPositions(
              positions,
              200000,
              this.trailArcBudget,
            );
          this.recordTrackCpu("trailCoordinates", conversionStart);
        }
        const constructionStart = performance.now();
        const tint = color.withAlpha(kind === "tracks"
          ? 0.78 * this.display.track_opacity
          : 0.55 * this.display.trail_opacity);
        let line = reuse ? prior[this.trailBatches.length].line : undefined;
        if (line) {
          if (active) line.positions = positions;
          line.material.uniforms.color = tint;
        } else {
          line = this.trails.add({
            positions,
            show: active,
            width: kind === "tracks" ? 1.6 : 2,
            material: Material.fromType("Color", { color: tint }),
          });
        }
        this.trailBatches.push({
          line,
          kind,
          points: run.points,
          ready: active,
        });
        this.recordTrackCpu("trailConstruction", constructionStart);
      }
    }
    this.trailGeometryMask = mask;
    this.trailGeometryReady = true;
    if (this.trailArcBudget.coarsened) this.trailsLimited = true;
    this.trailGeometryLimited = this.trailsLimited;
    this.styleTrails(mask);
    this.requestRender();
  }
  private releaseEmptyTrails() {
    // Cesium removeAll() can retain vertex arrays until another nonempty
    // update. Release stale hidden/empty GPU geometry without changing scene
    // draw order relative to axes, labels and other primitives.
    const primitives = this.scene.primitives;
    let index = 0;
    while (index < primitives.length && primitives.get(index) !== this.trails) index++;
    primitives.remove(this.trails);
    this.trails = primitives.add(decorativeLines(), index);
  }
  private styleTrails(mask: number) {
    const key = `${mask}:${this.display.track_opacity}:${this.display.trail_opacity}`;
    if (key === this.trailStyleKey) return;
    this.trailStyleKey = key;
    for (const batch of this.trailBatches) {
      const show = (mask & (batch.kind === "tracks" ? 1 : 2)) !== 0;
      if (show && !batch.ready) {
        // Globe additions take the budget-preserving rebuild above.
        batch.line.positions = batch.points.map((p) =>
          batch.kind === "tracks"
            ? this.pos(p)
            : this.groundPosition(p.lat, p.lon),
        );
        batch.ready = true;
      }
      batch.line.show = show;
      batch.line.material.uniforms.color.alpha =
        batch.kind === "tracks"
          ? 0.78 * this.display.track_opacity
          : 0.55 * this.display.trail_opacity;
    }
    this.trailsLimited = mask !== 0 && this.trailGeometryLimited;
    this.trailStyleUpdates++;
    this.requestRender();
  }
  setDisplayOptions(options: DisplayOptions) {
    const previous = this.display;
    const { density_maximum: nextMaximum, ...otherOptions } = options;
    const { density_maximum: previousMaximum } = previous;
    const scaleValue = (maximum: DisplayOptions["density_maximum"]) =>
      typeof maximum === "object" ? maximum?.fixed : maximum;
    if (
      scaleValue(nextMaximum) === scaleValue(previousMaximum) &&
      Object.keys(otherOptions).every(
        (key) =>
          otherOptions[key as keyof typeof otherOptions] ===
          previous[key as keyof typeof otherOptions],
      )
    )
      return;
    this.display = { ...options };
    if (!this.viewer) return;
    this.stopFades();
    if (
      previous.point_scale !== options.point_scale ||
      previous.show_points !== options.show_points ||
      previous.show_shape_centers !== options.show_shape_centers
    )
      this.rebuild(true);
    else {
      if (
        previous.show_tracks !== options.show_tracks ||
        previous.show_trails !== options.show_trails ||
        previous.track_opacity !== options.track_opacity ||
        previous.trail_opacity !== options.trail_opacity ||
        previous.trail_pixels !== options.trail_pixels ||
        previous.trail_gap_minutes !== options.trail_gap_minutes
      )
        this.rebuildTrails();
      if (this.displayLayer.packet)
        void this.displayLayer.set(this.displayLayer.packet, options);
    }
    this.setSelection([...this.selected]);
    this.requestRender();
  }
  private radiusGroundAt(pixel: Cartesian2) {
    const point = nearestGroundLocation(
      this.resident ? this.resident.visiblePoints() : this.renderPoints,
      p => this.project(this.groundPosition(p.lat, p.lon)), pixel.x, pixel.y,
    );
    return point ? this.groundPosition(point.lat, point.lon) : this.groundAt(pixel);
  }
  private groundAt(pixel: Cartesian2) {
    const ray = this.camera.getPickRay(pixel);
    return (
      (ray && this.scene.globe.pick(ray, this.scene)) ||
      this.camera.pickEllipsoid(pixel, Ellipsoid.WGS84)
    );
  }
  private centerGround() {
    const pixel = new Cartesian2(
      this.host.clientWidth / 2,
      this.host.clientHeight / 2,
    );
    const picked = (
      // In a flat space-time view use the exact projection plane. A pick on
      // a rendered tile can shift the orbit radius as tiles refine. On the
      // globe, the exact WGS84 surface also keeps polar headings stable.
      ((this.mode === "globe" || this.mode === "space-time") && !this.terrain
        ? this.camera.pickEllipsoid(pixel, Ellipsoid.WGS84)
        : this.groundAt(pixel))
    );
    if(picked)return picked;
    // A zoom/legacy camera may put the center ray into space. Orbit around the
    // Earth below the current camera, never an unrelated dataset's center.
    if(this.mode === "globe") {
      const ground=Ellipsoid.WGS84.scaleToGeodeticSurface(this.camera.positionWC);
      if(ground)return ground;
    }
    return Cartesian3.fromDegrees(
        (this.bounds[0] + this.bounds[2]) / 2,
        (this.bounds[1] + this.bounds[3]) / 2,
      );
  }
  private globeFramingRadius() {
    return Ellipsoid.WGS84.maximumRadius+Math.max(0,(this.terrain?.maximum || 0)*this.exaggeration);
  }
  private moveWorld(delta: Cartesian3) {
    Cartesian3.add(
      this.camera.position,
      this.camera.worldToCameraCoordinatesVector(delta, new Cartesian3()),
      this.camera.position,
    );
  }
  private constrainCamera() {
    if (!this.resources || this.scene.mode === SceneMode.MORPHING) return;
    if (this.mode === "map") return;
    if (this.mode === "globe") {
      const p = Cartographic.fromCartesian(this.camera.positionWC);
      if (!p) return;
      const floor =
        this.groundHeight(
          CesiumMath.toDegrees(p.latitude),
          CesiumMath.toDegrees(p.longitude),
        ) + 2;
      const height = Math.max(floor, Math.min(8e7, p.height));
      if (height !== p.height) {
        const target = Cartesian3.fromRadians(p.longitude, p.latitude, height);
        this.moveWorld(
          Cartesian3.subtract(target, this.camera.positionWC, new Cartesian3()),
        );
      }
      if (!this.flightPose && keepGlobeInView(this.camera, this.globeFramingRadius()))
        this.requestRender();
    } else {
      const height = this.camera.positionWC.x;
      const floor = Math.max(2, this.centerGroundHeight() + 2);
      const clamped = Math.max(floor, Math.min(8e7, height));
      if (clamped !== height)
        this.moveWorld(new Cartesian3(clamped - height, 0, 0));
    }
  }
  private centerGroundHeight() {
    return this.groundHeight(
      (this.bounds[1] + this.bounds[3]) / 2,
      (this.bounds[0] + this.bounds[2]) / 2,
    );
  }
  /** Cesium's CV/2D world axes are (height,easting,northing), not ECEF. */
  private cameraWorldPosition(ecef: Cartesian3) {
    if (this.scene.mode === SceneMode.SCENE3D) return ecef;
    const projected = this.scene.mapProjection.project(
      Cartographic.fromCartesian(ecef),
    );
    return new Cartesian3(projected.z, projected.x, projected.y);
  }
  bearing() {
    const degrees =
      this.mode === "globe"
        ? this.globeOrientation().heading
        : CesiumMath.toDegrees(this.camera.heading);
    const wrapped = ((degrees % 360) + 360) % 360;
    return Math.min(wrapped, 360 - wrapped) < 1e-8 ? 0 : wrapped;
  }
  tilt() {
    if (this.mode === "globe") return this.globeOrientation().tilt;
    return this.mode === "map"
      ? 0
      : Math.max(
          0,
          Math.min(89.5, 90 + CesiumMath.toDegrees(this.camera.pitch)),
        );
  }
  private globeOrientation() {
    // Orbit controls describe orientation at the ground focus, matching lookAt.
    // Cesium camera.heading/pitch instead use the frame under the camera, which
    // drifts away from that focus at orbital distances and oblique angles.
    const inverse = Matrix4.inverseTransformation(
      Transforms.eastNorthUpToFixedFrame(this.centerGround()),
      new Matrix4(),
    );
    const direction = Matrix4.multiplyByPointAsVector(
      inverse,
      this.camera.directionWC,
      new Cartesian3(),
    );
    const up = Matrix4.multiplyByPointAsVector(
      inverse,
      this.camera.upWC,
      new Cartesian3(),
    );
    const horizontal = Math.hypot(direction.x, direction.y);
    const heading = CesiumMath.toDegrees(
      horizontal < 1e-4
        ? Math.atan2(up.x, up.y)
        : Math.atan2(direction.x, direction.y),
    );
    return {
      heading: ((heading % 360) + 360) % 360,
      tilt: Math.max(
        0,
        Math.min(
          89.5,
          CesiumMath.toDegrees(Math.atan2(horizontal, -direction.z)),
        ),
      ),
    };
  }
  private startPointerOrbit(pixel: Cartesian2): PointerOrbit | undefined {
    const picked =
      (!webGPU && this.scene.pickPositionSupported && this.scene.pickPosition(pixel)) ||
      this.groundAt(pixel);
    if (!picked) return;
    const pivot = this.cameraWorldPosition(picked);
    const offset = Cartesian3.subtract(
      this.camera.positionWC,
      pivot,
      new Cartesian3(),
    );
    if (Cartesian3.magnitudeSquared(offset) < 1e-6) return;
    const vertical =
      this.mode === "globe"
        ? Ellipsoid.WGS84.geodeticSurfaceNormal(picked, new Cartesian3())
        : Cartesian3.UNIT_X;
    if (!vertical) return;
    const pitchAxis = Cartesian3.cross(vertical, offset, new Cartesian3());
    const tilt = Math.atan2(
      Cartesian3.magnitude(pitchAxis),
      Cartesian3.dot(vertical, offset),
    );
    if (Cartesian3.magnitudeSquared(pitchAxis) < 1e-8)
      Cartesian3.clone(this.camera.rightWC, pitchAxis);
    return {
      pivot,
      offset,
      vertical,
      pitchAxis: Cartesian3.normalize(pitchAxis, pitchAxis),
      tilt,
      direction: Cartesian3.clone(this.camera.directionWC),
      up: Cartesian3.clone(this.camera.upWC),
    };
  }

  private orbitAroundPointer(orbit: PointerOrbit, dx: number, dy: number) {
    const tilt = CesiumMath.clamp(
      orbit.tilt - CesiumMath.toRadians(dy * 0.2),
      0,
      Math.max(orbit.tilt, CesiumMath.toRadians(85)),
    );
    const yaw = Quaternion.fromAxisAngle(
      orbit.vertical,
      CesiumMath.toRadians(-dx * 0.3),
    );
    const pitch = Quaternion.fromAxisAngle(orbit.pitchAxis, tilt - orbit.tilt);
    const rotation = Matrix3.fromQuaternion(Quaternion.multiply(yaw, pitch, yaw));

    // Rotate the eye and its viewing axes together so the picked surface point
    // projects to the pointer-down pixel, even when it is off-center.
    const destination = Matrix3.multiplyByVector(
      rotation,
      orbit.offset,
      new Cartesian3(),
    );
    Cartesian3.add(orbit.pivot, destination, destination);
    const direction = Matrix3.multiplyByVector(
      rotation,
      orbit.direction,
      new Cartesian3(),
    );
    const up = Matrix3.multiplyByVector(rotation, orbit.up, new Cartesian3());
    this.camera.worldToCameraCoordinatesPoint(destination, destination);
    this.camera.worldToCameraCoordinatesVector(direction, direction);
    this.camera.worldToCameraCoordinatesVector(up, up);
    Cartesian3.clone(destination, this.camera.position);
    Cartesian3.clone(direction, this.camera.direction);
    Cartesian3.clone(up, this.camera.up);
    Cartesian3.cross(direction, up, this.camera.right);
    this.requestRender();
    this.controls.dispatchEvent(new Event("change"));
    this.onSceneChange();
  }

  private rotationAnchor() {
    const target = Cartesian3.clone(this.centerGround());
    // Retain one focus for the whole gesture instead of picking the ground
    // again after each camera change, which accumulates sideways movement.
    return {
      target,
      range: Cartesian3.distance(this.camera.positionWC, this.cameraWorldPosition(target)),
      heading: this.bearing(),
      tilt: this.tilt(),
    };
  }
  private orient(
    heading: number,
    tilt: number,
    pivot?: { target: Cartesian3; range: number },
  ) {
    this.setGlobeFlight(false);
    this.flightPose = false;
    if (this.mode === "map") {
      const center = Cartographic.fromCartesian(this.centerGround());
      this.lookAtGeographic(
        [
          CesiumMath.toDegrees(center.longitude),
          CesiumMath.toDegrees(center.latitude),
          center.height,
        ],
        this.navigationDistance(),
        heading,
        0,
      );
      this.onSceneChange();
      return;
    }
    const target = pivot?.target || this.centerGround(),
      range = pivot?.range ?? Cartesian3.distance(
        this.camera.positionWC,
        this.cameraWorldPosition(target),
      );
    this.camera.lookAt(
      target,
      new HeadingPitchRange(
        CesiumMath.toRadians(heading),
        CesiumMath.toRadians(Math.max(0, Math.min(85, tilt)) - 90),
        range,
      ),
    );
    this.preserveNadirHeading(heading, tilt);
    this.camera.lookAtTransform(Matrix4.IDENTITY);
    this.requestRender();
    this.controls.dispatchEvent(new Event("change"));
    this.onSceneChange();
  }
  setBearing(degrees: number) {
    this.orient(degrees, this.tilt());
  }
  /** North also recovers a lost globe, without fitting data or changing zoom.
   * Close regional views retain their existing ground focus and tilt. */
  faceNorth() {
    this.cancelNavigation();
    if(this.mode === "globe" && (globeOverviewAngle(this.camera,this.globeFramingRadius())>=0 ||
       !this.camera.pickEllipsoid(new Cartesian2(this.host.clientWidth/2,this.host.clientHeight/2),Ellipsoid.WGS84))) {
      const p=Cartographic.fromCartesian(this.camera.positionWC);
      const lon=CesiumMath.toDegrees(p.longitude),lat=CesiumMath.toDegrees(p.latitude),height=this.groundHeight(lat,lon);
      const range=Cartesian3.distance(this.camera.positionWC,Cartesian3.fromDegrees(lon,lat,height));
      this.lookAtGeographic([lon,lat,height],Math.max(2,range),0,0);
      this.onSceneChange();
    }else this.setBearing(0);
  }
  setTilt(degrees: number) {
    this.orient(this.bearing(), degrees);
  }
  /** Grab navigation: the displayed surface follows the pointer. No inertia. */
  orbitPixels(dx: number, dy: number) {
    this.orient(this.bearing() - dx * 0.7, this.tilt() - dy * 0.55);
  }
  private preserveNadirHeading(heading: number, tilt: number) {
    if (Math.max(0, tilt) > 0.001) return;
    // Cesium lookAt uses a fixed east vector when looking straight down,
    // discarding heading at that singularity. Keep the requested ENU heading
    // before leaving the target's local reference frame.
    const h = CesiumMath.toRadians(heading);
    Cartesian3.fromElements(Math.cos(h), -Math.sin(h), 0, this.camera.right);
    Cartesian3.cross(this.camera.right, this.camera.direction, this.camera.up);
    Cartesian3.normalize(this.camera.up, this.camera.up);
  }
  /** Move displayed geography in screen directions: +x right, +y down. */
  panPixels(x: number, y: number) {
    this.flightPose = false;
    if (this.mode === "globe") {
      const angle = Math.min(
        0.2,
        Math.max(0.000001, this.camera.positionCartographic.height / 6378137),
      );
      // Cesium's rotateLeft/Up follow the constrained geographic axis, which
      // swaps or reverses screen directions when the globe heading changes.
      if (x)
        this.camera.rotate(
          this.camera.up,
          (x / Math.max(1, this.host.clientWidth)) * angle,
        );
      if (y)
        this.camera.rotate(
          this.camera.right,
          (y / Math.max(1, this.host.clientHeight)) * angle,
        );
    } else {
      const f = this.camera.frustum as { right?: number; left?: number };
      const metres =
        this.mode === "map" && f.right !== undefined && f.left !== undefined
          ? (f.right - f.left) / Math.max(1, this.host.clientWidth)
          : Math.max(2, this.camera.positionCartographic.height) /
            Math.max(1, this.host.clientHeight);
      this.camera.moveRight(-x * metres);
      this.camera.moveUp(y * metres);
    }
    this.constrainCamera();
    this.requestRender();
    this.onSceneChange();
  }
  private changeAltitude(direction: number) {
    this.flightPose = false;
    if (this.mode === "map") return;
    const amount =
      Math.max(10, Math.abs(this.camera.positionCartographic.height) * 0.08) *
      direction;
    const normal =
      this.mode === "globe"
        ? Ellipsoid.WGS84.geodeticSurfaceNormal(
            this.camera.positionWC,
            new Cartesian3(),
          )
        : Cartesian3.UNIT_X;
    this.moveWorld(
      Cartesian3.multiplyByScalar(normal, amount, new Cartesian3()),
    );
    this.constrainCamera();
    this.requestRender();
    this.onSceneChange();
  }
  setGlobeFlight(enabled: boolean, interactive = false) {
    if (
      enabled &&
      (this.mode !== "globe" || !this.viewer || this.recovering || this.disposed)
    )
      throw Error("INVALID_ARGUMENT: flight requires the 3D Globe");
    this.setFlightInput(enabled, interactive);
  }
  private setFlightInput(enabled: boolean, interactive = false) {
    this.clearFlightTap();
    if (enabled === this.flightActive) return;
    const controller = this.scene.screenSpaceCameraController;
    if (enabled) {
      this.cancelNavigation();
      this.hideTooltip();
      this.viewer.canvas.style.cursor = "";
    } else {
      this.stopFlightInput();
      this.spectate = undefined;
      if (this.spectateBounceAnimationTime !== undefined) {
        controller.bounceAnimationTime = this.spectateBounceAnimationTime;
        this.spectateBounceAnimationTime = undefined;
      }
    }
    this.flightActive = enabled;
    this.inputSuspended = false;
    controller.enableInputs = !enabled;
    this.onFlightChange();
    if (enabled && interactive) this.focusFlight(true);
  }
  private focusFlight(lock = false) {
    const canvas = this.viewer.canvas;
    canvas.focus({ preventScroll: true });
    if (!lock || document.pointerLockElement === canvas) return;
    // The canvas also accepts free mouse look on hosts without pointer lock.
    try {
      void Promise.resolve(canvas.requestPointerLock?.()).catch(() => {});
    } catch {}
  }
  startSpectating(
    entity: string,
    points: readonly TrackPoint[],
    window: { start: number; end: number; speed: number; increment: number },
    interactive = true,
  ) {
    if (this.mode === "map" || !this.viewer || this.recovering || this.disposed)
      throw Error("Spectate requires Globe or Time view");
    this.setGlobeFlight(false);
    this.setFlightInput(true);
    if (this.mode === "space-time") {
      const controller = this.scene.screenSpaceCameraController as
        typeof this.scene.screenSpaceCameraController & {
          _tween?: { cancelTween(): void };
        };
      this.spectateBounceAnimationTime = controller.bounceAnimationTime;
      // Cesium 1.146 advances its Columbus View map-edge tween even with
      // inputs disabled. A zero duration skips it in Cesium's TweenCollection.
      controller.bounceAnimationTime = 0;
      controller._tween?.cancelTween();
    }
    this.spectate = {
      entity,
      track: new SpectateTrack(points),
      clock: new PlaybackClock(window.speed, performance.now(), window.increment),
      elapsed: 0,
      start: window.start,
      duration: window.end - window.start,
      offset: 0,
      direction: 1,
      height: 120,
      yaw: 0,
      pitch: -25,
    };
    this.placeSpectateCamera();
    if (interactive) this.focusFlight();
    this.onFlightChange();
  }
  setSpectateDirection(direction: "forward" | "reverse") {
    if (!this.spectate)
      throw Error("INVALID_ARGUMENT: start spectating an entity before changing direction");
    this.updateSpectate(performance.now());
    this.spectate.direction = direction === "forward" ? 1 : -1;
    this.placeSpectateCamera();
  }
  updateSpectateRate(speed?: number, increment?: number) {
    const clock = this.spectate?.clock;
    if (speed !== undefined) clock?.setSpeed(speed);
    if (increment !== undefined) clock?.setIncrement(increment);
  }
  private updateSpectate(now: number) {
    const state = this.spectate;
    if (!state) return;
    const elapsed = state.clock.seconds(now);
    const offset = CesiumMath.clamp(
      state.offset + state.direction * (elapsed - state.elapsed),
      0,
      state.duration,
    );
    state.elapsed = elapsed;
    if (offset === state.offset) return;
    state.offset = offset;
    this.placeSpectateCamera();
  }
  private placeSpectateCamera(up = 0) {
    const state = this.spectate!;
    const projected = this.mode === "space-time";
    const { a, b, time, fraction, lat, lon, heading } = state.track.sample(
      state.start + state.offset,
      projected ? (point) => this.spectatePointHeight(point) : undefined,
    );
    const ground = this.groundHeight(lat, lon) + 2;
    const floor = projected ? Math.max(ground, 2, this.centerGroundHeight() + 2) : ground;
    let height = ground;
    if (this.physicalAltitude) {
      height = CesiumMath.lerp(this.spectatePointHeight(a), this.spectatePointHeight(b), fraction);
    } else if (projected) {
      height = CesiumMath.lerp(
        this.groundHeight(a.lat, a.lon), this.groundHeight(b.lat, b.lon), fraction,
      ) + 2 + timeElevationFraction(time, this.lo, this.hi) * this.timeHeightMeters;
    } else if (this.globeTime)
      height += timeElevationFraction(time, this.lo, this.hi) * this.timeHeightMeters;
    const altitude = CesiumMath.clamp(
      CesiumMath.clamp(height + state.height, floor, 8e7) + up,
      floor,
      8e7,
    );
    if (up) state.height = altitude - height;
    this.flightPose = true;
    this.camera.setView({
      destination: Cartesian3.fromDegrees(lon, lat, altitude),
      orientation: {
        heading: CesiumMath.toRadians(heading + state.yaw + (state.direction === -1 ? 180 : 0)),
        pitch: CesiumMath.toRadians(state.pitch),
        roll: 0,
      },
    });
    this.requestRender();
    this.settleNavigation();
  }
  private spectatePointHeight(point: TrackPoint) {
    if (this.physicalAltitude) return this.resources.altitudeHeight(point)!;
    return this.groundHeight(point.lat, point.lon) + 2 +
      timeElevationFraction(point.time, this.lo, this.hi) * this.timeHeightMeters;
  }
  private clearFlightTap() {
    clearTimeout(this.flightTapTimer);
    this.flightTapTimer = undefined;
    this.flightSpaceTap = 0;
  }
  private stopFlightInput() {
    this.flightPointerLocked = false;
    this.flightKeys.clear();
    this.flightFrame = 0;
    this.flightLookPoint = undefined;
    if (document.pointerLockElement === this.viewer?.canvas)
      document.exitPointerLock();
  }
  globeFlightKey(event: KeyboardEvent, togglePlayback: () => void) {
    if (
      (this.mode !== "globe" && !this.spectate) ||
      this.recovering ||
      event.target !== this.viewer?.canvas ||
      event.metaKey ||
      event.altKey ||
      (event.ctrlKey && !this.flightActive)
    )
      return false;
    const key = event.code;
    const horizontal = ["KeyW", "KeyA", "KeyS", "KeyD"].includes(key);
    const sprint = key === "ControlLeft" || key === "ControlRight";
    if (this.spectate && (horizontal || sprint)) {
      event.preventDefault();
      if (!event.repeat && (key === "KeyW" || key === "KeyS")) {
        this.setSpectateDirection(key === "KeyW" ? "forward" : "reverse");
      }
      return true;
    }
    if (key === "Space" && !event.repeat && !this.spectate) {
      const now = performance.now();
      if (this.flightSpaceTap && now - this.flightSpaceTap <= 275) {
        this.setGlobeFlight(!this.flightActive, true);
        event.preventDefault();
        return true;
      }
      this.flightSpaceTap = now;
      if (!this.flightActive)
        this.flightTapTimer = setTimeout(() => {
          this.clearFlightTap();
          if (document.activeElement === this.viewer.canvas) togglePlayback();
        }, 275);
    }
    if (key !== "Space" && !(
      this.flightActive && (horizontal || sprint || key === "ShiftLeft" || key === "ShiftRight")
    ))
      return false;
    event.preventDefault();
    if (this.flightActive && !event.repeat) {
      if (!this.flightKeys.size) this.flightFrame = performance.now();
      this.flightKeys.add(key);
      this.requestRender();
    }
    return true;
  }
  private updateGlobeFlight(now: number) {
    if (!this.flightKeys.size) return;
    const seconds = Math.min(0.05, Math.max(0, (now - this.flightFrame) / 1000));
    this.flightFrame = now;
    const held = (key: string) => Number(this.flightKeys.has(key));
    const forward = held("KeyW") - held("KeyS"),
      right = held("KeyD") - held("KeyA"),
      up = held("Space") - Number(held("ShiftLeft") || held("ShiftRight"));
    if (!seconds || !(forward || right || up)) return;
    const position = this.camera.positionCartographic;
    const clearance =
      position.height -
      this.groundHeight(
        CesiumMath.toDegrees(position.latitude),
        CesiumMath.toDegrees(position.longitude),
      );
    const sprint = forward > 0 && (held("ControlLeft") || held("ControlRight"));
    const distance =
      (CesiumMath.clamp(clearance * 0.35, 4, 5e6) * seconds * (sprint ? 1.5 : 1)) /
      Math.max(1, Math.hypot(forward, right, up));
    this.stepGlobeFlight(forward * distance, right * distance, up * distance);
  }
  /** Shared by held input and bounded MCP/CLI moves. Yaw and pitch are relative degrees. */
  stepGlobeFlight(forward = 0, right = 0, up = 0, yaw = 0, pitch = 0) {
    if (!this.flightActive)
      throw Error("INVALID_ARGUMENT: enable Globe flight before stepping");
    if (!(forward || right || up || yaw || pitch)) return;
    if (this.spectate) {
      if (forward || right)
        throw Error("INVALID_ARGUMENT: horizontal flight is locked to the spectated track");
      this.spectate.yaw = (this.spectate.yaw + yaw) % 360;
      this.spectate.pitch = CesiumMath.clamp(this.spectate.pitch + pitch, -89.99, 89.99);
      this.placeSpectateCamera(up);
      return;
    }
    const camera = this.camera;
    const position = camera.positionCartographic;
    const enu = Transforms.eastNorthUpToFixedFrame(camera.positionWC);
    const local = Matrix4.inverseTransformation(enu, new Matrix4());
    const direction = Matrix4.multiplyByPointAsVector(local, camera.directionWC, new Cartesian3());
    const horizontal = Math.hypot(direction.x, direction.y);
    // At nadir or zenith the direction has no horizontal bearing.
    const rightAxis = Matrix4.multiplyByPointAsVector(local, camera.rightWC, new Cartesian3());
    const heading = horizontal > 1e-8
      ? Math.atan2(direction.x, direction.y)
      : Math.atan2(-rightAxis.y, rightAxis.x);
    const elevation = Math.atan2(direction.z, horizontal);
    let destination: Cartesian3 | undefined;
    if (forward || right || up) {
      const dx = forward * Math.sin(heading) + right * Math.cos(heading);
      const dy = forward * Math.cos(heading) - right * Math.sin(heading);
      const next = Cartographic.fromCartesian(
        Matrix4.multiplyByPoint(enu, new Cartesian3(dx, dy, 0), new Cartesian3()),
      );
      destination = Cartesian3.fromRadians(next.longitude, next.latitude, position.height + up);
    }
    this.flightPose = true;
    camera.setView({
      destination,
      orientation: {
        heading: heading + CesiumMath.toRadians(yaw),
        pitch: pitch
          ? CesiumMath.clamp(
              elevation + CesiumMath.toRadians(pitch),
              -Math.PI / 2 + 1e-6,
              Math.PI / 2 - 1e-6,
            )
          : elevation,
        roll: 0,
      },
    });
    this.constrainCamera();
    this.requestRender();
    this.settleNavigation();
  }
  /** Map keyboard shortcuts never consume keys belonging to another UI surface. */
  navigationKey(event: KeyboardEvent) {
    const target = event.target;
    if (
      !(target instanceof Node) ||
      !this.host.contains(target) ||
      event.ctrlKey ||
      event.metaKey ||
      (target instanceof Element &&
        target.closest(
          'input,textarea,select,[contenteditable="true"],[role="slider"]',
        ))
    )
      return false;
    if (this.flightActive) return false;
    const key = event.key.toLowerCase(),
      step = event.altKey ? 0.25 : 1;
    if (["arrowleft", "arrowright", "arrowup", "arrowdown"].includes(key)) {
      if (event.shiftKey) {
        if (this.mode !== "map") {
          if (key === "arrowleft" || key === "arrowright")
            this.setBearing(
              this.bearing() + (key === "arrowleft" ? -10 : 10) * step,
            );
          else this.setTilt(this.tilt() + (key === "arrowup" ? -5 : 5) * step);
        }
      } else
        this.panPixels(
          (key === "arrowleft" ? 60 : key === "arrowright" ? -60 : 0) * step,
          (key === "arrowup" ? 60 : key === "arrowdown" ? -60 : 0) * step,
        );
    } else if (key === "pageup" || key === "pagedown") {
      if (event.shiftKey)
        this.changeAltitude((key === "pageup" ? 1 : -1) * step);
      else this.zoom(Math.exp((key === "pageup" ? 0.25 : -0.25) * step));
    } else if (["+", "=", "-"].includes(key))
      this.zoom(Math.exp((key === "-" ? -0.25 : 0.25) * step));
    else if (!event.altKey && key === "n") this.faceNorth();
    else if (!event.altKey && key === "u") this.setTilt(0);
    else if (!event.altKey && (key === "r" || key === "f")) this.fit();
    else return false;
    event.preventDefault();
    return true;
  }
  cancelNavigation() {
    this.cancelPendingPick();
    this.camera?.cancelFlight();
    const flying = this.flightActive;
    this.setGlobeFlight(false);
    if (!this.drag) return flying;
    const drag = this.drag;
    this.drag = undefined;
    this.box.style.display = "none";
    this.inputSuspended = true;
    this.scene.screenSpaceCameraController.enableInputs = false;
    if (this.viewer.canvas.hasPointerCapture(drag.pointer))
      this.viewer.canvas.releasePointerCapture(drag.pointer);
    this.requestRender();
    return true;
  }
  /** Camera range (or 2D view width) for the logarithmic navigation slider. */
  navigationDistance() {
    const f = this.camera.frustum as { left?: number; right?: number };
    if (this.mode === "map" && f.left !== undefined && f.right !== undefined)
      return Math.max(2, f.right - f.left);
    return Math.max(
      2,
      Cartesian3.distance(
        this.camera.positionWC,
        this.cameraWorldPosition(this.centerGround()),
      ),
    );
  }
  zoom(factor: number) {
    this.zoomAt(
      factor,
      new Cartesian2(this.host.clientWidth / 2, this.host.clientHeight / 2),
    );
  }
  private zoomAt(factor: number, pixel: Cartesian2) {
    this.setGlobeFlight(false);
    this.flightPose = false;
    if (!finite(factor) || factor <= 0) return;
    const anchor = this.groundAt(pixel);
    const frustum = this.camera.frustum as {
      right?: number;
      left?: number;
      top?: number;
      bottom?: number;
    };
    if (
      this.mode === "map" &&
      frustum.right !== undefined &&
      frustum.left !== undefined &&
      frustum.top !== undefined &&
      frustum.bottom !== undefined
    ) {
      const width = frustum.right - frustum.left;
      const scale =
        Math.max(2, Math.min(2 * Math.PI * 6378137, width / factor)) / width;
      frustum.left *= scale;
      frustum.right *= scale;
      frustum.top *= scale;
      frustum.bottom *= scale;
      const after = anchor && this.groundAt(pixel);
      if (anchor && after)
        this.moveWorld(
          Cartesian3.subtract(
            this.cameraWorldPosition(anchor),
            this.cameraWorldPosition(after),
            new Cartesian3(),
          ),
        );
    } else {
      const ground = anchor || this.centerGround();
      const delta = Cartesian3.subtract(
        this.cameraWorldPosition(ground),
        this.camera.positionWC,
        new Cartesian3(),
      );
      const distance = Cartesian3.magnitude(delta);
      if (distance > 0) {
        const target = Math.max(2, Math.min(8e7, distance / factor));
        this.moveWorld(
          Cartesian3.multiplyByScalar(
            delta,
            1 - target / distance,
            new Cartesian3(),
          ),
        );
      }
    }
    this.constrainCamera();
    this.requestRender();
    this.onSceneChange();
  }
  mapZoom() {
    const globeRectangle =
      this.scene.mode === SceneMode.SCENE3D
        ? this.camera.computeViewRectangle(Ellipsoid.WGS84)
        : undefined;
    const bounds =
      this.scene.mode === SceneMode.SCENE3D ? null : this.visibleBounds();
    const frustum = this.camera.frustum as { left?: number; right?: number };
    // 2D's orthographic frustum is authoritative, including a wrapped map at the date line.
    const span =
      this.scene.mode === SceneMode.SCENE2D &&
      frustum.left !== undefined &&
      frustum.right !== undefined
        ? (frustum.right - frustum.left) / Ellipsoid.WGS84.maximumRadius
        : globeRectangle
          ? // Rectangle.width accounts for longitude wrap; the conservative
            // query bounds span the world when a viewport crosses the date line.
            globeRectangle.width
          : bounds
            ? CesiumMath.toRadians(Math.max(1e-9, bounds[2] - bounds[0]))
            : Math.min(
                2 * Math.PI,
                Math.max(1, this.camera.positionCartographic.height) /
                  Ellipsoid.WGS84.maximumRadius,
              );
    return Math.max(
      0,
      Math.min(
        24,
        Math.log2(
          (((2 * Math.PI) / Math.max(1e-12, span)) * this.host.clientWidth) /
            256,
        ),
      ),
    );
  }
  private projectedViewport(includeTime: boolean, wrapLongitude = false): Bounds | null {
    const terrain = this.terrain;
    const minHeight = terrain
      ? Math.min(0, terrain.minimum * this.exaggeration - 120)
      : 0;
    const maxHeight =
      (terrain ? Math.max(0, terrain.maximum * this.exaggeration + 120) : 0) +
      2 +
      (includeTime ? this.timeHeightMeters : 0);
    const volume = this.camera.frustum.computeCullingVolume(
      this.camera.positionWC,
      this.camera.directionWC,
      this.camera.upWC,
    );
    const projection = this.scene.mapProjection;
    const sw = projection.project(Cartographic.fromDegrees(-180, -90)),
      ne = projection.project(Cartographic.fromDegrees(180, 90));
    // Cesium's 2D infinite-scroll map can render another longitude copy. Clip around the camera,
    // then normalize a single copy or conservatively retain all longitudes across the date line.
    const flat = this.scene.mode === SceneMode.SCENE2D;
    const extent: [number, number, number, number] = flat
      ? [
          this.camera.positionWC.y -
            2 * Math.PI * Ellipsoid.WGS84.maximumRadius,
          sw.y,
          this.camera.positionWC.y +
            2 * Math.PI * Ellipsoid.WGS84.maximumRadius,
          ne.y,
        ]
      : [sw.x, sw.y, ne.x, ne.y];
    const bounds = projectedFrustumBounds(
      volume.planes,
      extent,
      minHeight,
      maxHeight,
    );
    if (!bounds) return null;
    const southWest = projection.unproject(
        new Cartesian3(bounds[0], bounds[1], 0),
      ),
      northEast = projection.unproject(new Cartesian3(bounds[2], bounds[3], 0));
    const epsilon = 1e-8; // Conservative rounding in degrees, approximately one millimetre at the equator.
    let west = CesiumMath.toDegrees(southWest.longitude),
      east = CesiumMath.toDegrees(northEast.longitude);
    if (flat) {
      const copy = Math.floor((west + 180) / 360) * 360;
      west -= copy;
      east -= copy;
      if (east > 180 + epsilon) {
        if (wrapLongitude && east - west < 360 - epsilon) east -= 360;
        else {
          west = -180;
          east = 180;
        }
      }
    }
    return [
      Math.max(-180, west - epsilon),
      Math.max(-90, CesiumMath.toDegrees(southWest.latitude) - epsilon),
      Math.min(180, east + epsilon),
      Math.min(90, CesiumMath.toDegrees(northEast.latitude) + epsilon),
    ];
  }

  visibleBounds(wrapLongitude = false): Bounds | null {
    if (!this.viewer) return null;
    if (this.scene.mode !== SceneMode.SCENE3D)
      return this.projectedViewport(false, wrapLongitude);
    const rect = this.camera.computeViewRectangle(Ellipsoid.WGS84);
    if (!rect) return null;
    const west = CesiumMath.toDegrees(rect.west),
      east = CesiumMath.toDegrees(rect.east);
    if (east < west && !wrapLongitude)
      return [
        -180,
        CesiumMath.toDegrees(rect.south),
        180,
        CesiumMath.toDegrees(rect.north),
      ];
    return [
      west,
      CesiumMath.toDegrees(rect.south),
      east,
      CesiumMath.toDegrees(rect.north),
    ];
  }
  visibleDataBounds(): Bounds | null {
    if (this.physicalAltitude || (this.mode === "globe" && this.globeTime))
      return null;
    // A ground footprint can exclude elevated events above the horizon. Globe time
    // uses the study bounds and existing bounded representative/cell budgets.
    // Intersect the whole displayed time-height prism: an elevated event can be visible above a ground footprint.
    return this.scene.mode === SceneMode.COLUMBUS_VIEW
      ? this.projectedViewport(true)
      : this.visibleBounds();
  }
  fit(wholeGlobe = false) {
    this.setGlobeFlight(false);
    this.flightPose = false;
    if (!this.viewer || this.disposed) return;
    if (
      this.mode === "globe" &&
      (this.globeTime || this.globeAltitude) &&
      !wholeGlobe &&
      this.bounds[2] - this.bounds[0] <= 150 &&
      this.bounds[3] - this.bounds[1] <= 100
    ) {
      // Frame the elevated volume as well as its ground footprint. Fitting only
      // the ellipsoid rectangle clips high-time events at the viewport edges.
      const positions = this.renderPoints.map((p) => this.pos(p));
      for (let row = 0; row <= 4; row++)
        for (let col = 0; col <= 8; col++) {
          const lat =
            this.bounds[1] + ((this.bounds[3] - this.bounds[1]) * row) / 4;
          const lon =
            this.bounds[0] + ((this.bounds[2] - this.bounds[0]) * col) / 8;
          positions.push(
            this.groundPosition(lat, lon),
            this.position(lat, lon, this.lo),
          );
        }
      const sphere = BoundingSphere.fromPoints(positions);
      const vertical =
        (this.camera.frustum as { fovy?: number }).fovy || Math.PI / 3;
      const horizontal =
        2 *
        Math.atan(
          (Math.tan(vertical / 2) * this.host.clientWidth) /
            Math.max(1, this.host.clientHeight),
        );
      const range = Math.max(
        100,
        sphere.radius / Math.sin(Math.min(vertical, horizontal) * 0.42),
      );
      this.camera.viewBoundingSphere(
        sphere,
        new HeadingPitchRange(0, CesiumMath.toRadians(-72), range),
      );
      this.camera.lookAtTransform(Matrix4.IDENTITY);
    } else if (
      this.mode === "globe" &&
      (wholeGlobe ||
        this.bounds[2] - this.bounds[0] > 150 ||
        this.bounds[3] - this.bounds[1] > 100)
    ) {
      // Fit the ellipsoid to the available viewport, never use a flat-map width as an orbital range.
      const aspect =
        this.host.clientWidth / Math.max(1, this.host.clientHeight);
      const vertical =
        (this.camera.frustum as { fovy?: number }).fovy || Math.PI / 3;
      const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * aspect);
      const timeHeight = this.globeAltitude
        ? Math.max(0, this.altitudeSummary().maximum)
        : this.globeTime
          ? this.timeHeightMeters
          : 0;
      const altitude =
        (Ellipsoid.WGS84.maximumRadius + timeHeight) /
          Math.sin(Math.min(vertical, horizontal) * 0.42) -
        Ellipsoid.WGS84.maximumRadius;
      this.camera.setView({
        destination: Cartesian3.fromDegrees(
          (this.bounds[0] + this.bounds[2]) / 2,
          (this.bounds[1] + this.bounds[3]) / 2,
          altitude,
        ),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
    } else {
      // Fit the study, never the camera-derived map window (which grows on zoom).
      const b = this.bounds,
        lon = (b[0] + b[2]) / 2,
        lat = (b[1] + b[3]) / 2;
      const rectangle = Rectangle.fromDegrees(
        Math.max(-180, b[0] - 0.005),
        Math.max(-90, b[1] - 0.005),
        Math.min(180, b[2] + 0.005),
        Math.min(90, b[3] + 0.005),
      );
      this.camera.setView({
        destination: rectangle,
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
      if (this.mode === "globe") {
        const target = Cartesian3.fromDegrees(
          lon,
          lat,
          this.groundHeight(lat, lon),
        );
        const range =
          Cartesian3.distance(
            this.camera.positionWC,
            this.cameraWorldPosition(target),
          ) * 1.12;
        this.camera.lookAt(
          target,
          new HeadingPitchRange(
            0,
            CesiumMath.toRadians(-72),
            Math.max(100, range),
          ),
        );
        this.camera.lookAtTransform(Matrix4.IDENTITY);
      } else if (this.mode !== "map") {
        const base = Cartesian3.fromDegrees(
          lon,
          lat,
          this.groundHeight(lat, lon) + this.displayHeightMeters * 0.35,
        );
        const width = Math.max(
          1000,
          Math.abs(b[2] - b[0]) *
            111319 *
            Math.max(0.05, Math.cos((lat * Math.PI) / 180)),
          Math.abs(b[3] - b[1]) * 111319,
        );
        const range = Math.max(
          width *
            (this.host.clientWidth / Math.max(1, this.host.clientHeight) > 1.8
              ? 1.6
              : 2.2),
          this.displayHeightMeters * 2.6,
        );
        this.camera.lookAt(
          base,
          new HeadingPitchRange(0, CesiumMath.toRadians(-42), range),
        );
        this.camera.lookAtTransform(Matrix4.IDENTITY);
      }
    }
    this.requestRender();
    this.controls.dispatchEvent(new Event("change"));
    this.onSceneChange();
  }
  /** Ground scale at the focus, independent of perspective/orthographic projection. */
  navigationFrame(): ViewNavigationState {
    const center = Cartographic.fromCartesian(this.centerGround());
    const frustum = this.camera.frustum as {
      fovy?: number;
      aspectRatio?: number;
    };
    const groundWidth =
      this.mode === "map"
        ? this.navigationDistance()
        : this.navigationDistance() *
          2 *
          Math.tan((frustum.fovy ?? Math.PI / 3) / 2) *
          (frustum.aspectRatio ??
            this.host.clientWidth / this.host.clientHeight);
    return {
      center: [
        CesiumMath.toDegrees(center.longitude),
        CesiumMath.toDegrees(center.latitude),
        center.height,
      ],
      ground_width: Math.max(0.01, Math.min(1e10, groundWidth)),
      heading: this.bearing(),
      tilt: this.tilt(),
      footprint: this.groundFootprint(),
    };
  }
  private groundFootprint(): [number, number, number][] {
    const w = this.host.clientWidth,
      h = this.host.clientHeight;
    const points = [
      [1, 1],
      [w - 1, 1],
      [w - 1, h - 1],
      [1, h - 1],
    ].flatMap(([x, y]) => {
      const pixel = new Cartesian2(x, y);
      // With no elevation source the ground is the exact WGS84 ellipsoid.
      // Picking a rendered globe triangle instead captures its LOD-dependent
      // chord, which can sit kilometres below that surface near the poles.
      // Refinement between capture and Sync must not change the visible area.
      const point =
        this.mode === "globe" && !this.terrain
          ? this.camera.pickEllipsoid(pixel, Ellipsoid.WGS84)
          : this.groundAt(pixel);
      if (!point) return [];
      const c = Cartographic.fromCartesian(point);
      return [
        [
          CesiumMath.toDegrees(c.longitude),
          CesiumMath.toDegrees(c.latitude),
          c.height,
        ] as [number, number, number],
      ];
    });
    // An Earth overview can sit entirely inside the viewport, so corner rays
    // miss it. Retain its conservative geographic area rather than zooming
    // the flat views into the centre of the globe.
    if (points.length < 4) {
      const bounds = this.visibleBounds();
      if (bounds)
        return [
          [bounds[0], bounds[1], 0],
          [bounds[2], bounds[1], 0],
          [bounds[2], bounds[3], 0],
          [bounds[0], bounds[3], 0],
        ];
    }
    return points;
  }
  private rememberView() {
    this.viewStates[this.mode] = {
      ...this.navigationFrame(),
      camera: this.captureCamera().cesium_camera,
    };
  }
  captureViewStates() {
    this.rememberView();
    return structuredClone(this.viewStates);
  }
  restoreViewStates(states: Record<string, ViewNavigationState> = {}) {
    // Called at workspace/saved-view boundaries, including legacy files.
    this.viewStates = structuredClone(states);
  }
  restoreCurrentView() {
    const state = this.viewStates[this.mode];
    if (!state) return false;
    if (
      state.camera &&
      this.restoreCamera({ renderer: "cesium", cesium_camera: state.camera })
    )
      return true;
    const f = this.camera.frustum as { fovy?: number; aspectRatio?: number };
    const distance =
      this.mode === "map"
        ? state.ground_width
        : state.ground_width /
          (2 *
            Math.tan((f.fovy ?? Math.PI / 3) / 2) *
            (f.aspectRatio ?? this.host.clientWidth / this.host.clientHeight));
    this.lookAtGeographic(
      state.center,
      distance,
      state.heading,
      this.mode === "map" ? 0 : state.tilt,
    );
    // A tilted perspective and a flat map cannot share identical screen
    // bounds. Fit the source's visible ground corners while keeping its focus
    // and heading. This preserves the selected area across projections.
    if (state.footprint?.length) {
      const center = this.cameraWorldPosition(
        Cartesian3.fromDegrees(...state.center),
      );
      const aspect = this.host.clientWidth / this.host.clientHeight;
      const tangent = Math.tan((f.fovy ?? Math.PI / 3) / 2);
      let fit = 2;
      for (const point of state.footprint) {
        const delta = Cartesian3.subtract(
          this.cameraWorldPosition(Cartesian3.fromDegrees(...point)),
          center,
          new Cartesian3(),
        );
        const x = Math.abs(Cartesian3.dot(delta, this.camera.rightWC));
        const y = Math.abs(Cartesian3.dot(delta, this.camera.upWC));
        const depth = Cartesian3.dot(delta, this.camera.directionWC);
        fit = Math.max(
          fit,
          this.mode === "map"
            ? Math.max(x * 2, y * 2 * aspect)
            : Math.max(x / (tangent * aspect) - depth, y / tangent - depth),
        );
      }
      this.lookAtGeographic(
        state.center,
        Math.min(8e7, Math.max(distance, fit) * 1.002),
        state.heading,
        this.mode === "map" ? 0 : state.tilt,
      );
    }
    return true;
  }
  /** One-shot geographic sync; raw Cesium camera vectors never cross projections. */
  syncViews() {
    this.cancelNavigation();
    const frame = this.navigationFrame();
    for (const mode of ["space-time", "map", "globe"]) {
      if (mode !== this.mode)
        this.viewStates[mode] = {
          ...structuredClone(frame),
          tilt: mode === "map" ? 0 : frame.tilt,
        };
    }
    this.rememberView();
  }
  lookAtGeographic(
    center: number[],
    distance: number,
    heading: number,
    tilt: number,
  ) {
    this.setGlobeFlight(false);
    this.flightPose = false;
    if (this.mode === "map" && tilt !== 0)
      throw Error("Map stays flat; tilt must be zero");
    this.camera.lookAt(
      Cartesian3.fromDegrees(center[0], center[1], center[2]),
      new HeadingPitchRange(
        CesiumMath.toRadians(heading),
        CesiumMath.toRadians(tilt - 90),
        distance,
      ),
    );
    if (this.mode !== "map") this.preserveNadirHeading(heading, tilt);
    this.camera.lookAtTransform(Matrix4.IDENTITY);
    if (this.mode === "map") {
      this.camera.setView({
        orientation: {
          heading: CesiumMath.toRadians(heading),
          pitch: -Math.PI / 2,
          roll: 0,
        },
      });
      const state = this.captureCamera();
      state.cesium_camera.frustum_width = distance;
      this.restoreCamera(state);
    }
    this.requestRender();
    this.controls.dispatchEvent(new Event("change"));
  }
  captureCamera() {
    return captureCamera(this.camera);
  }
  restoreCamera(scene: SceneState) {
    if (!restoreCamera(this.camera, this.mode, scene)) return false;
    this.requestRender();
    this.controls.dispatchEvent(new Event("change"));
    return true;
  }
  projectEvent(id: string): { x: number; y: number } | null {
    const p = this.resident ? this.resident.visiblePoint(id) : this.pointById.get(id),
      projected = p && this.project(this.resident?.pointPosition(id) || this.pos(p));
    return projected ? { x: projected.x, y: projected.y } : null;
  }
  diagnostics() {
    const intervals = [...this.frameIntervals].sort((a, b) => a - b),
      cpu = [...this.renderTimes].sort((a, b) => a - b);
    const active = performance.now() - this.lastRendered < 250;
    const triangleCount = this.trianglePoints.filter((p) =>
      this.glyphById.has(p.id),
    ).length;
    // Query only on explicit diagnostics requests, outside per-frame telemetry.
    const gl = webGPU ? null : this.viewer.canvas.getContext("webgl2");
    const debug = gl?.getExtension("WEBGL_debug_renderer_info");
    const adapter = pilot.graphics?.(this.viewer);
    return {
      engine: "CesiumJS",
      geometryReuse: {
        builds: this.geometryBuilds,
        selectionStyleUpdates: this.geometryStyleUpdates,
      },
      experimentalPlayback: {
        active: this.smoothPlaybackActive,
        kind: this.resident
          ? "resident"
          : this.smoothHeatmap
            ? "heatmap"
            : null,
        resident: this.resident?.diagnostics() || null,
        terrainSamples: this.residentTerrainSamples,
      },
      graphics: {
        renderer: adapter?.renderer ??
          gl?.getParameter(
            debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
          ) ?? null,
        vendor: adapter?.vendor ??
          gl?.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR) ??
          null,
        version: webGPU ? rendererName : gl?.getParameter(gl.VERSION) ?? null,
        framebuffer: [this.viewer.canvas.width, this.viewer.canvas.height],
        resolutionScale: this.viewer.resolutionScale,
      },
      trackCpuStages: Object.fromEntries(
        Object.entries(this.trackCpuStages).map(([name, sample]) => [
          name,
          { ...sample },
        ]),
      ),
      navigation: {
        inertia: false,
        freeLook: false,
        northUpOnly: false,
        flatOnly: this.mode === "map",
        gestureMaximumTiltDegrees: 85,
        keyboardFocus: "map",
        active: !!this.drag,
      },
      spaceTimeFloor:
        this.mode === "space-time"
          ? {
              bounds: this.spaceTimeFloor ? [...this.spaceTimeFloor] : null,
              role: "time-axis-reference",
              mapBounds: this.visibleBounds(),
              grabHandleAnchor: "viewport-edge",
              padding: spaceTimePadding(
                this.host.clientWidth,
                this.host.clientHeight,
              ),
            }
          : null,
      playbackFade: this.playbackFade,
      playbackFadeAmount: this.playbackFadeAmount,
      globeTime: this.globeTime,
      globeAltitude: this.globeAltitude,
      timeAltitude: this.timeAltitude,
      physicalAltitude: this.physicalAltitude,
      altitude: this.altitudeSummary(),
      globeTimeScale: this.globeTimeScale,
      timeHeightMeters: this.timeHeightMeters,
      displayTimeBounds: [this.lo, this.hi],
      contextRecoveries: this.contextRecoveries,
      recovering: this.recovering,
      renderErrorCount: this.renderErrors,
      lastRenderError: this.lastRenderError,
      sceneMode: this.scene.mode,
      pointCount: this.renderPoints.length - triangleCount,
      triangleCount,
      allocatedMarkerSlots:
        this.glyphs.length +
        this.triangles.length +
        this.arrivingPoints.length +
        this.arrivingTriangles.length,
      resourceGovernor: this.resourceGovernor.diagnostics(),
      lastResourceGeometryMs: this.lastResourceGeometryMs,
      fadingPointCount: this.fading.length,
      fadingTriangleCount: this.fadingTriangles.length,
      fadingStemSegments: this.fadeTrails
        .filter((c) => c.kind === "stems")
        .reduce((n, c) => n + c.segments, 0),
      fadingTrackSegments: this.fadeTrails
        .filter((c) => c.kind === "tracks")
        .reduce((n, c) => n + c.segments, 0),
      fadingTrailSegments: this.fadeTrails
        .filter((c) => c.kind === "trails")
        .reduce((n, c) => n + c.segments, 0),
      fadeDurationsMs: { arrival: 180, departure: this.fadeDepartureMs },
      arrivingPointCount: this.arrivingPoints.length,
      arrivingTriangleCount: this.arrivingTriangles.length,
      triangleVisibleCount: this.trianglePoints.filter(
        (p) => this.glyphById.get(p.id)?.show,
      ).length,
      selectionCount: this.selections.length,
      geometryFeatures: this.geometryFeatures.length,
      geometryPrimitives: this.shapes.length,
      trackPolylines: this.trailBatches.filter((b) => b.line.show).length,
      allocatedTrackPolylines: this.trails.length,
      allocatedTrackVertices: this.trailBatches.reduce(
        (n, b) => n + b.line.positions.length,
        0,
      ),
      stemSegments: this.stemsPrimitive?.show ? this.stemSegments : 0,
      resourceReuse: {
        markerCollectionBuilds: this.markerCollectionBuilds,
        markerCollectionReuses: this.markerCollectionReuses,
        playbackMarkerPatches: this.playbackMarkerPatches,
        playbackMarkerReuses: this.playbackMarkerReuses,
        playbackMarkerOrderFallbacks: this.playbackMarkerOrderFallbacks,
        playbackMarkerCompactions: this.playbackMarkerCompactions,
        playbackMarkerSmallRebuilds: this.playbackMarkerSmallRebuilds,
        stemGeometryBuilds: this.stemGeometryBuilds,
        trailSorts: this.trailSorts,
        trailGeometryBuilds: this.trailGeometryBuilds,
        trailStyleUpdates: this.trailStyleUpdates,
        trailGlobeStreamRebuilds: this.trailGlobeStreamRebuilds,
        trackPositionReuses: this.trackPositionReuses,
        trackPositionSharingEnabled: this.trackPositionSharingEnabled,
      },
      trailInputEdges: this.trailBatches.some((b) => b.line.show)
        ? this.trailInputEdges
        : 0,
      trailOutputEdges: this.trailBatches.some((b) => b.line.show)
        ? this.trailOutputEdges
        : 0,
      geodesicRendering: {
        geometry: { ...this.geometryArcBudget },
        trails: this.trailBatches.some((b) => b.line.show)
          ? {
              ...this.trailArcBudget,
              sourceSegments:
                this.trailOutputEdges *
                (Number(
                  this.display.show_tracks && this.display.track_opacity > 0,
                ) +
                  Number(
                    this.display.show_trails && this.display.trail_opacity > 0,
                  )),
            }
          : createArcBudget(0),
        maximumAddedVertices: 400000,
        sourceEndpointBudget: 400000,
      },
      axisLabels: this.axisLabels.length,
      orbitHandles: this.handles.show ? this.handles.length : 0,
      axisGrabHandle: this.axisHandle.show ? this.axisHandle.length : 0,
      timeAxisAnchor: this.timeAxisAnchor,
      flightActive: this.flightActive,
      spectatingEntity: this.spectatingEntity ?? null,
      spectatingDirection: this.spectate
        ? (this.spectate.direction === 1 ? "forward" : "reverse")
        : null,
      requestRenderMode: this.scene.requestRenderMode,
      performance: {
        updateRateLimitHz: this.viewer.targetFrameRate ?? null,
        renderedFrames: this.renderedFrames,
        active,
        sampleFrames: intervals.length,
        // CPU submission time excludes asynchronous GPU execution.
        fps:
          active && intervals.length
            ? (1000 * intervals.length) / intervals.reduce((a, b) => a + b, 0)
            : null,
        frameP95Ms: intervals[Math.floor(intervals.length * 0.95)] ?? null,
        renderCpuP95Ms: cpu[Math.floor(cpu.length * 0.95)] ?? null,
      },
      terrain: this.resources.status,
      effectError: this.effectError,
    };
  }
  /** Cheap per-render sample: do not enumerate Events or query GPU state. */
  frameTelemetry() {
    const terrain = this.resources.status;
    return [
      this.lastFrameIntervalMs,
      this.lastRenderCpuMs,
      Number(this.scene.globe.show && !this.scene.globe.tilesLoaded),
      terrain.terrainPendingTiles,
      terrain.terrainProviderChanges,
      this.renderErrors,
      this.contextRecoveries,
    ];
  }
  setTerrainDatum(datum: "egm96" | "ellipsoid" | "unresolved-msl") {
    this.resources?.setVerticalDatum(datum);
  }
  resize() {
    if (this.viewer && !this.disposed) {
      this.applyResourceGraphics();
      this.viewer.resize();
      this.updateAxes();
      this.requestRender();
    }
  }
  requestRender() {
    if (this.viewer && !this.disposed && !this.viewer.isDestroyed()) {
      this.idleUpdates?.wake();
      this.renderQueued = true;
      this.scene.requestRender();
    }
  }
  draw() {
    this.requestRender();
  }
  private settleNavigation() {
    // Queue persistence immediately so Save or Quit can flush the latest pose
    // even before the renderer is idle. Geometry still waits for navigation.
    this.onSceneChange();
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.disposed || this.drag) return;
      this.rebuildTrails();
      this.updateAxes();
      this.onViewportChange();
    }, 160);
  }
  private pickRevision = 0;
  // Limit the CPU scan to a small, stable layer of ordinary event circles.
  // Other primitives can mask a marker even when they have no pick ID.
  private centerEventAt(pixel: Cartesian2) {
    const scene = this.scene, camera = this.camera;
    if (
      this.terrain || this.physicalAltitude ||
      this.globeTime || this.flightActive || this.spectate || this.theme === "light" ||
      this.selected.size || this.resident || this.pendingResident || this.layerSymbologyActive ||
      this.displayLayer.active || this.gis.descriptors.length || this.geometryFeatures.length ||
      this.playbackMarkersDirty || (this.mode !== "space-time" && this.stemsPrimitive?.show) || this.fadeTrails.length ||
      this.triangles.length || this.arrivingPoints.length || this.arrivingTriangles.length ||
      this.fading.length || this.fadingTriangles.length || this.selections.length ||
      this.axisHandle.show || this.handles.show || !this.display.show_points || !this.glyphs.show ||
      !this.renderPoints.length || this.renderPoints.length > 16384 ||
      this.renderPoints.length !== this.glyphs.length || !scene.requestRenderMode
    ) return;

    const map = this.mapProjector();
    const projection = camera.frustum.projectionMatrix;
    const { drawingBufferWidth: width, drawingBufferHeight: height, canvas } = scene;
    if (this.mode === "map") {
      if (!map) return;
      // The rotated viewport must stay in one copy of the world. At very
      // high zoom subpixel errors in the GPU transform become significant.
      const extent = Math.abs(camera.rightWC.y / projection[0]) + Math.abs(camera.upWC.y / projection[5]);
      if (Math.abs(camera.positionWC.y) + extent >= Math.PI * Ellipsoid.WGS84.maximumRadius ||
          Math.abs(projection[0]) * width > 2) return;
    } else if (this.mode === "space-time") {
      if (scene.mode !== SceneMode.COLUMBUS_VIEW || !(scene.mapProjection instanceof GeographicProjection) ||
          projection[11] !== -1 || !scene.logarithmicDepthBuffer || camera.positionWC.x <= eventGroundOffset) return;
    } else if (scene.mode !== SceneMode.SCENE3D || projection[11] !== -1) return;

    const focal = Math.max(Math.abs(projection[0]) * width, Math.abs(projection[5]) * height) / 2;
    const span = this.mode === "space-time" ? this.timeHeightMeters : 0;
    const time = this.mode === "space-time" ? {
      metersPerDegree: Ellipsoid.WGS84.maximumRadius * Math.PI / 180,
      base: eventGroundOffset,
      elevation: (epoch: number) => timeElevationFraction(epoch, this.lo, this.hi) * span,
      stems: !!this.stemsPrimitive?.show,
      stemsAfterRims: false,
      minDepth: Math.max(100000, 1000 * focal),
    } : undefined;
    if (time?.stems) {
      // The renderer encodes pick IDs in RGBA. Only treat colored stem
      // fragments as misses while all allocated IDs have a zero alpha byte.
      const context = (scene as typeof scene & { context?: { _nextPickColor?: number } }).context;
      if (!((context?._nextPickColor ?? Infinity) < 0x1000000)) return;
      // Cesium sorts translucent pick commands front to back by bounding
      // volume. An unpickable stem writes color but no depth. Only rely on
      // it masking a rim if every batch follows the point collection.
      type Commands = { _colorCommands?: { pass: number; boundingVolume: {
        distanceSquaredTo(camera: Cartesian3): number;
      }}[] };
      const circles = (this.glyphs as Commands)._colorCommands;
      const lines = (this.stemsPrimitive as Commands)._colorCommands;
      const rim = circles?.length === 2 && circles[1];
      if (rim && lines?.length) {
        const pointDistance = rim.boundingVolume.distanceSquaredTo(camera.positionWC);
        time.stemsAfterRims = lines.every(c => c.pass === rim.pass &&
          c.boundingVolume.distanceSquaredTo(camera.positionWC) > pointDistance + 1);
      }
    }
    const wide = map ? focal <= 0.001 :
      scene.logarithmicDepthBuffer && Cartesian3.magnitude(camera.positionWC) - Ellipsoid.WGS84.maximumRadius > 1000 * focal;
    const id = centerEvent(pixel.x, pixel.y, this.glyphs, this.renderPoints, {
      width, height, map, time, wide, camera: camera.positionWC,
      matrix: Matrix4.multiply(projection, camera.viewMatrix, new Matrix4()),
      scaleX: width / canvas.clientWidth, scaleY: height / canvas.clientHeight,
      pixelRatio: (scene as typeof scene & { pixelRatio?: number }).pixelRatio ?? 0,
    });
    if (id !== undefined) return { id: { kind: "event", id } };
  }
  private pickId(x: number, y: number, press?: PressPick) {
    const pixel = new Cartesian2(x, y);
    const scene = this.scene;
    const isHex = (id: PickId | undefined) =>
      id?.kind === "cluster" && !!id.bin.cell.hex_id;
    const firstHit = (hit: ReturnType<typeof scene.pick>, exact?: PickId): PickId | undefined => {
      const first = hit?.id as PickId | undefined;
      // The wider event hit target can overlap a neighboring H3 cell. Test
      // the actual pixel for density geometry before accepting a hex hit.
      if (isHex(exact)) return exact;
      if (this.resident && hit?.id?.residentEntity !== undefined) {
        const id = this.resident.pick(hit.id.residentEntity, x, y, p => this.project(this.resident!.pointPosition(p.id) || this.pos(p)),!!hit.id.residentSelection);
        if (id) return { kind: "event", id };
      }
      if (first?.kind && !isHex(first)) return first;
      return this.gis.pick(hit);
    };
    const fromStack = (stack: ReturnType<typeof scene.drillPick>): PickId | undefined => {
      // Track/axis strokes can be nearer than their coincident marker. Walk the real GPU pick stack;
      // never invent an event ID for a whole entity's track.
      if (this.resident) for (const candidate of stack) {
        if (candidate.id?.residentEntity === undefined) continue;
        const id=this.resident.pick(candidate.id.residentEntity,x,y,p => this.project(this.resident!.pointPosition(p.id) || this.pos(p)),!!candidate.id.residentSelection);
        if (id) return {kind:"event",id};
      }
      const item = stack.find(
        (hit) =>
          hit.id?.kind === "event" ||
          hit.id?.kind === "geometry" ||
          (hit.id?.kind === "cluster" && !isHex(hit.id)),
      );
      if (item) return item.id as PickId;
    };
    const projected = (): PickId | undefined => {
      const r = this.viewer.canvas.getBoundingClientRect(),
        bin = this.displayLayer.pick(x + r.left, y + r.top);
      return bin ? { kind: "cluster", bin } : undefined;
    };
    if (webGPU) {
      const signal = this.abort.signal;
      const read = async () => {
        const { hit, exact } = await this.stationaryPicks!.pick(
          pixel, 7, this.displayLayer.hasHexDensity, press,
        );
        if (signal.aborted) return;
        const picked = firstHit(hit, exact?.id);
        if (picked) return picked;
        if (!hit) return projected();
        const stack = await scene.drillPick(pixel, 16, 7, 7);
        if (!signal.aborted) return fromStack(stack) ?? projected();
      };
      return read().catch(() => signal.aborted ? undefined : projected());
    }
    try {
      const hit = scene.pick(pixel, 7, 7);
      const exact = this.displayLayer.hasHexDensity ? scene.pick(pixel, 1, 1)?.id : undefined;
      return firstHit(hit, exact) ?? (hit && fromStack(scene.drillPick(pixel, 16, 7, 7))) ?? projected();
    } catch {
      return projected();
    }
  }

  private flushPendingPick() {
    clearTimeout(this.pendingPick);
    this.pendingPick = undefined;
    this.pickGesture = undefined;
    const action = this.pendingPickAction;
    this.pendingPickAction = undefined;
    action?.();
  }
  private hideTooltip() {
    clearTimeout(this.hoverHintTimer);
    this.hoverHintTimer = undefined;
    this.hoverHintKey = "";
    this.tooltip.style.display = "none";
  }
  private cancelPendingPick(restore = false) {
    this.pickRevision++;
    this.pickGesture = undefined;
    this.pendingPickAction = undefined;
    clearTimeout(this.pendingPick);
    this.pendingPick = undefined;
    if (restore) this.clickSequence?.restore?.();
    this.clickSequence = undefined;
  }
  private bindCanvas() {
    const canvas = this.viewer.canvas,
      signal = this.abort.signal;
    canvas.tabIndex = 0;
    canvas.addEventListener("keyup", (event) => {
      this.flightKeys.delete(event.code);
      if (!this.flightKeys.size) this.flightFrame = 0;
    }, { signal });
    canvas.addEventListener("blur", () => {
      this.clearFlightTap();
      this.stopFlightInput();
    }, { signal });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      this.clearFlightTap();
      this.stopFlightInput();
    }, { signal });
    document.addEventListener("pointerlockchange", () => {
      this.flightLookPoint = undefined;
      const locked = document.pointerLockElement === canvas;
      if (!locked && this.flightPointerLocked) this.setGlobeFlight(false);
      this.flightPointerLocked = locked;
      if (locked && !this.flightActive) document.exitPointerLock();
    }, { signal });
    canvas.setAttribute(
      "aria-label",
      "Map view. Arrow keys pan; plus and minus zoom; N faces north and recenters a Globe overview; U looks down; R fits events.",
    );
    canvas.addEventListener("mousemove", (event) => {
      if (!this.flightActive || document.activeElement !== canvas) return;
      const locked = document.pointerLockElement === canvas;
      const last = this.flightLookPoint;
      this.flightLookPoint = new Cartesian2(event.clientX, event.clientY);
      const dx = locked ? event.movementX : last ? event.clientX - last.x : 0;
      const dy = locked ? event.movementY : last ? event.clientY - last.y : 0;
      this.stepGlobeFlight(0, 0, 0, dx * 0.15, -dy * 0.15);
    }, { signal });
    // The native click may arrive before the asynchronous WebGPU ID, or
    // after a synchronous WebGL pick. Commit reversible evidence as soon as
    // both arrive. The second click leaves the first rollback receipt intact.
    canvas.addEventListener(
      "click",
      (event) => {
        const gesture = this.pickGesture;
        if (event.button !== 0 || !gesture) return;
        if (
          !this.clickSequence ||
          event.detail <= 1 ||
          event.detail % 2 !== 0 ||
          Math.hypot(
            this.clickSequence.x - event.clientX,
            this.clickSequence.y - event.clientY,
          ) > 5
        ) {
          this.clickSequence = {
            at: performance.now(),
            x: event.clientX,
            y: event.clientY,
          };
          gesture.clicked = true;
          if (gesture.reversible) this.flushPendingPick();
        }
      },
      { signal },
    );
    canvas.addEventListener(
      "wheel",
      (event) => {
        this.hideTooltip();
        if (
          this.disposed ||
          this.recovering ||
          !this.scene.screenSpaceCameraController.enableInputs
        )
          return;
        event.preventDefault();
        event.stopImmediatePropagation();
        // A wheel/pinch-style map gesture makes navigation keys, especially
        // North recovery, available without requiring an extra canvas click.
        canvas.focus({ preventScroll: true });
        const rect = canvas.getBoundingClientRect();
        const delta =
          event.deltaY *
          (event.deltaMode === 1
            ? 16
            : event.deltaMode === 2
              ? this.host.clientHeight
              : 1);
        if (event.shiftKey) {
          if (this.mode !== "map") this.setTilt(this.tilt() + delta * 0.05);
        } else if (event.ctrlKey || event.metaKey) {
          if (this.mode !== "map")
            this.setBearing(this.bearing() + delta * 0.05);
        } else
          this.zoomAt(
            Math.exp(
              Math.max(
                -0.65,
                Math.min(0.65, -delta * 0.002 * (event.altKey ? 0.25 : 1)),
              ),
            ),
            new Cartesian2(event.clientX - rect.left, event.clientY - rect.top),
          );
      },
      { signal, passive: false, capture: true },
    );
    canvas.addEventListener(
      "dblclick",
      (event) => {
        if (
          this.flightActive ||
          event.button !== 0 ||
          event.shiftKey ||
          event.ctrlKey ||
          event.metaKey ||
          this.boxMode
        )
          return;
        event.preventDefault();
        this.cancelPendingPick(true);
        const r = canvas.getBoundingClientRect();
        this.zoomAt(
          1.8,
          new Cartesian2(event.clientX - r.left, event.clientY - r.top),
        );
      },
      { signal },
    );
    let orderedPicks: Promise<void> | undefined;
    canvas.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0 || !(e.shiftKey || e.ctrlKey || e.metaKey)) {
          this.pickRevision++;
          orderedPicks = undefined;
        }
        this.pickGesture = undefined;
        this.hideTooltip();
        if (e.button > 2 || this.recovering) return;
        if (this.flightActive) {
          this.focusFlight(this.spectate !== undefined && e.button === 0);
          e.preventDefault();
          return;
        }
        const sameClick =
          e.button === 0 &&
          !e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          this.clickSequence &&
          performance.now() - this.clickSequence.at < 600 &&
          Math.hypot(
            this.clickSequence.x - e.clientX,
            this.clickSequence.y - e.clientY,
          ) <= 5;
        if (!sameClick) this.flushPendingPick();
        canvas.focus({ preventScroll: true });
        this.inputSuspended = false;
        this.scene.screenSpaceCameraController.enableInputs = true;
        if (e.button === 1 && this.mode === "map") {
          e.preventDefault();
          return;
        }
        const r = canvas.getBoundingClientRect();
        const navigation =
          e.button === 2
            ? "zoom"
            : this.mode !== "map" &&
                (e.button === 1 || (!this.boxMode && (e.ctrlKey || e.shiftKey)))
              ? e.button === 1
                ? "tilt"
                : "orbit"
              : undefined;
        const anchor = new Cartesian2(e.clientX - r.left, e.clientY - r.top);
        const pointerOrbit =
          navigation === "orbit" || navigation === "tilt"
            ? this.startPointerOrbit(anchor)
            : undefined;
        this.drag = {
          x: e.clientX,
          y: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          box: e.button === 0 && this.boxMode,
          add: e.shiftKey || e.ctrlKey || e.metaKey,
          pointer: e.pointerId,
          button: e.button,
          navigation,
          anchor,
          press: e.button === 0 && e.pointerType === "mouse" && !this.boxMode && !navigation && !sameClick
            ? this.stationaryPicks?.press(anchor, 7) : undefined,
          pointerOrbit,
          rotation:
            this.mode !== "map" && navigation && !pointerOrbit
              ? this.rotationAnchor()
              : undefined,
        };
        if (this.drag.box || navigation) {
          this.scene.screenSpaceCameraController.enableInputs = false;
          canvas.setPointerCapture(e.pointerId);
          e.preventDefault();
        }
      },
      { signal },
    );
    canvas.addEventListener(
      "pointermove",
      (e) => {
        if (this.flightActive) return;
        const r = canvas.getBoundingClientRect(),
          drag = this.drag;
        if (drag && drag.pointer !== e.pointerId) return;
        if (
          drag &&
          !drag.moved &&
          Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 5
        ) {
          drag.moved = true;
          if (!drag.box) this.flightPose = false;
          this.cancelPendingPick();
        }
        if (drag?.navigation) {
          const dx = e.clientX - drag.lastX,
            dy = e.clientY - drag.lastY;
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
          if (!drag.moved) return;
          if (drag.pointerOrbit) {
            this.orbitAroundPointer(
              drag.pointerOrbit,
              e.clientX - drag.x,
              e.clientY - drag.y,
            );
            return;
          }
          if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) <= 5) return;
          const rotation = drag.rotation;
          if (rotation) {
            rotation.heading += dx * 0.3;
            if (drag.navigation === "zoom")
              rotation.range = Math.max(
                2,
                Math.min(
                  8e7,
                  rotation.range /
                    Math.exp(Math.max(-0.65, Math.min(0.65, dy * 0.008))),
                ),
              );
            else
              rotation.tilt = Math.max(
                0,
                Math.min(85, rotation.tilt - dy * 0.2),
              );
            this.orient(rotation.heading, rotation.tilt, rotation);
          } else if (drag.navigation === "zoom" && dy) {
            this.zoomAt(
              Math.exp(Math.max(-0.65, Math.min(0.65, dy * 0.008))),
              drag.anchor,
            );
          }
          return;
        }
        if (drag?.box) {
          this.box.style.display = "block";
          this.box.style.left = `${Math.min(drag.x, e.clientX) - r.left}px`;
          this.box.style.top = `${Math.min(drag.y, e.clientY) - r.top}px`;
          this.box.style.width = `${Math.abs(e.clientX - drag.x)}px`;
          this.box.style.height = `${Math.abs(e.clientY - drag.y)}px`;
          return;
        }
        if (drag) {
          this.hideTooltip();
          return;
        }
        this.hideTooltip();
        const x = e.clientX - r.left,
          y = e.clientY - r.top;
        canvas.style.cursor = this.boxMode ? "crosshair" : "";
        const hoverKey = `${x}/${y}`;
        this.hoverHintKey = hoverKey;
        // Hover hints already wait a second. Do the expensive GPU pick once,
        // at that point, so crossing the canvas to start a pan cannot block it.
        this.hoverHintTimer = setTimeout(async () => {
          if (
            this.disposed ||
            this.recovering ||
            this.drag ||
            this.hoverHintKey !== hoverKey
          )
            return;
          const result = this.pickId(x, y);
          const id = result instanceof Promise ? await result : result;
          if (signal.aborted || this.drag || this.hoverHintKey !== hoverKey) return;
          const point =
            id && (id.kind === "event" || id.kind === "geometry")
              ? this.resident?.point(id.id) || this.pointById.get(id.id)
              : undefined;
          if (id?.kind === "cluster")
            this.tooltip.textContent = `${id.bin.count.toLocaleString()} events · click to zoom; Shift-click selects evidence`;
          else if (point)
            this.tooltip.textContent = `${(this.resident ? this.residentNames : this.names)[point.entity] || "Event"} · ${time(point.time)} UTC${point.inferred ? " · Location unknown · inferred display position" : point.shapeCenter ? " · Shape center (derived surface location)" : ""}`;
          else return;
          canvas.style.cursor = "pointer";
          this.tooltip.style.left = `${Math.min(this.host.clientWidth - 240, x + 14)}px`;
          this.tooltip.style.top = `${y + 12}px`;
          this.tooltip.style.display = "block";
        }, TOOLTIP_DELAY_MS);
      },
      { signal },
    );
    const up = async (e: PointerEvent) => {
      const drag = this.drag;
      if (!drag) {
        if (this.inputSuspended) {
          this.inputSuspended = false;
          this.scene.screenSpaceCameraController.enableInputs = true;
        }
        return;
      }
      if (drag.pointer !== e.pointerId || drag.button !== e.button) return;
      this.drag = undefined;
      this.settleNavigation();
      this.scene.screenSpaceCameraController.enableInputs = true;
      this.box.style.display = "none";
      const r = canvas.getBoundingClientRect(),
        distance = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
      if (canvas.hasPointerCapture(e.pointerId))
        canvas.releasePointerCapture(e.pointerId);
      if (drag.button === 1) return;
      if (drag.button === 2) {
        if (!drag.moved && distance <= 5) {
          this.cancelPendingPick(true);
          const revision = ++this.pickRevision;
          const result = this.pickId(e.clientX - r.left, e.clientY - r.top);
          const id = result instanceof Promise ? await result : result;
          if (signal.aborted || revision !== this.pickRevision || this.recovering) return;
          if (id && (id.kind === "event" || id.kind === "geometry"))
            this.onContextPick(id.id);
          else if (id?.kind === "gis") this.onGisPick(id.layer, id.id);
          else {
            const ground = this.radiusGroundAt(drag.anchor);
            if (ground) {
              const c = Cartographic.fromCartesian(ground);
              this.onRadiusQuery(
                CesiumMath.toDegrees(c.latitude),
                CesiumMath.toDegrees(c.longitude),
                { x: e.clientX, y: e.clientY },
              );
            }
          }
        }
        return;
      }
      if (drag.box && distance > 5) {
        const left = Math.min(drag.x, e.clientX) - r.left,
          right = Math.max(drag.x, e.clientX) - r.left,
          top = Math.min(drag.y, e.clientY) - r.top,
          bottom = Math.max(drag.y, e.clientY) - r.top;
        const inside = (p: Cartesian3) => {
          const s = this.project(p);
          return (
            !!s && s.x >= left && s.x <= right && s.y >= top && s.y <= bottom
          );
        };
        const ids = (
          this.resident ? this.resident.visiblePoints() : this.renderPoints
        )
          .filter((p) =>
            inside(this.resident?.pointPosition(p.id) || this.pos(p)),
          )
          .map((p) => p.id);
        const cells = this.displayLayer.active
          ? this.displayLayer.inBox(
              Math.min(drag.x, e.clientX),
              Math.min(drag.y, e.clientY),
              Math.max(drag.x, e.clientX),
              Math.max(drag.y, e.clientY),
            )
          : [];
        for (const feature of this.geometryFeatures) {
          if (ids.includes(feature.id)) continue;
          const projected = ([lon, lat]: [number, number]) =>
            this.project(this.position(lat, lon, feature.time));
          const box = { left, right, top, bottom };
          const intersects =
            feature.shape.points.some((p) => {
              const q = projected(p);
              return (
                q && q.x >= left && q.x <= right && q.y >= top && q.y <= bottom
              );
            }) ||
            feature.shape.lines.some((line) =>
              lineIntersectsBox(line.map(projected), box),
            ) ||
            feature.shape.polygons.some((polygon) =>
              polygonIntersectsBox(
                polygon.map((r) => r.map(projected)),
                box,
              ),
            );
          if (intersects) ids.push(feature.id);
        }
        if (cells.length) this.onClusters(cells, drag.add, ids);
        else this.onPick(ids, drag.add);
        return;
      }
      // A pan can finish back where it began; it must not become a click.
      if (drag.moved || distance > 5) return;
      const gesture = { clicked: false, reversible: false };
      this.pickGesture = gesture;
      const revision = this.pickRevision;
      const result = this.pickId(e.clientX - r.left, e.clientY - r.top, drag.press);
      const commit = (id: PickId | undefined) => {
        if (signal.aborted || revision !== this.pickRevision || this.recovering) return;
        const apply = (superseded = false) => {
          if (this.disposed) return;
          const sequence = this.clickSequence;
          if (id?.kind === "cluster") {
            if (drag.add) this.onClusters([id.bin.cell], true, []);
            else this.onCluster(id.bin);
          } else if (id && (id.kind === "event" || id.kind === "geometry")) {
            const restore = this.onPick([id.id], drag.add);
            if (sequence && !superseded) sequence.restore = restore || undefined;
          } else if (id?.kind === "gis") this.onGisPick(id.layer, id.id);
          else if (!drag.add) {
            const restore = this.onPick([], false);
            if (sequence && !superseded) sequence.restore = restore || undefined;
          }
        };
        // A second additive press can arrive before the first GPU read.
        // Finish the earlier click without clearing the new gesture or timer.
        if (this.pickGesture !== gesture) {
          if (gesture.clicked) apply(true);
          return;
        }
        clearTimeout(this.pendingPick);
        this.pendingPickAction = apply;
        gesture.reversible = !drag.add && (id?.kind === "event" || id?.kind === "geometry");
        if (gesture.clicked && gesture.reversible) this.flushPendingPick();
        else this.pendingPick = setTimeout(() => this.flushPendingPick(), 250);
      };
      if (result instanceof Promise) {
        // Issue reads in parallel but commit a Shift/Ctrl selection in input order.
        const pending = orderedPicks
          ? Promise.all([orderedPicks, result]).then(([, id]) => commit(id))
          : result.then(commit);
        orderedPicks = pending;
        try {
          await pending;
        } finally {
          if (orderedPicks === pending) orderedPicks = undefined;
        }
      } else commit(result);
    };
    canvas.addEventListener("pointerup", up, { signal });
    window.addEventListener("pointerup", up, { signal });
    const resetPointer = () => {
      if (this.drag) this.settleNavigation();
      this.drag = undefined;
      this.inputSuspended = false;
      this.box.style.display = "none";
      this.scene.screenSpaceCameraController.enableInputs = !this.flightActive;
    };
    canvas.addEventListener("pointercancel", resetPointer, { signal });
    window.addEventListener(
      "blur",
      () => {
        resetPointer();
        this.clearFlightTap();
        this.stopFlightInput();
        this.cancelPendingPick();
      },
      { signal },
    );
    canvas.addEventListener(
      "pointerleave",
      () => {
        this.flightLookPoint = undefined;
        this.hideTooltip();
      },
      { signal },
    );
    canvas.addEventListener("contextmenu", (e) => e.preventDefault(), {
      signal,
    });
  }
  /** App UI capture must remain available even if the classic GPU context fails. */
  async captureConsistent<T>(
    capture: () => Promise<T>,
    _uiIdentity: () => { revision: number; workspace_id?: string },
  ): Promise<T> {
    try {
      this.requestRender();
    } catch {}
    return capture();
  }
  async screenshot() {
    const deadline = performance.now() + 3000;
    const waitForReady = async (promise: Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    "Graphics are initializing or restoring; retry the screenshot after graphics are ready",
                  ),
                ),
              Math.max(1, deadline - performance.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    await waitForReady(this.ready);
    if (this.recoveryPromise) await waitForReady(this.recoveryPromise);
    if (this.disposed) throw new Error("View is closed");
    if (this.recovering)
      throw new Error(
        "Graphics context is unavailable; retry once graphics restoration finishes",
      );
    const pending = () =>
      this.resources.status.basemapPending > 0 ||
      this.displayLayer.diagnostics.pending ||
      (this.scene.globe.show && !this.scene.globe.tilesLoaded);
    // Imagery readiness can precede its native texture upload by several frames.
    // Require consecutive settled frames, restarting if terrain/effects enqueue more work.
    let settledFrames = 0;
    do {
      if (this.recovering)
        throw new Error(
          "Graphics context is unavailable; retry once graphics restoration finishes",
        );
      this.requestRender();
      this.viewer.render();
      await new Promise<void>((resolve) => setTimeout(resolve, 16));
      settledFrames = pending() ? 0 : settledFrames + 1;
      if (settledFrames >= 5) break;
      if (!settledFrames)
        await new Promise((resolve) => setTimeout(resolve, 40));
    } while (performance.now() < deadline && !this.disposed);
    if (this.disposed) throw new Error("View is closed");
    if (pending() || settledFrames < 5)
      throw new Error(
        "Map imagery or display effects are still loading; retry the screenshot after loading finishes",
      );
    const source = this.viewer.canvas,
      result = document.createElement("canvas"),
      credits = [
        ...new Set(["Natural Earth · public domain", ...this.mapCredits]),
      ];
    const footer = credits.length ? Math.max(28, credits.length * 17 + 12) : 0;
    // Provider URLs must stay legible, not clipped on a narrow viewport export.
    const measure = result.getContext("2d")!;
    measure.font = "12px sans-serif";
    result.width = Math.max(
      source.width,
      ...credits.map(
        (credit) => Math.ceil(measure.measureText(credit).width) + 20,
      ),
    );
    result.height = source.height + footer;
    const context = result.getContext("2d")!;
    // Axis and time labels are native Cesium LabelCollection glyphs,
    // already present in the GPU canvas at their visible screen positions.
    // With the normal non-preserved WebGL buffer, copy immediately after a
    // requested render, before yielding to presentation (which can clear it).
    this.requestRender();
    this.viewer.render();
    context.drawImage(source, 0, 0);
    if (footer) {
      context.fillStyle = this.theme === "light" ? "#f1f5f8" : "#13212d";
      context.fillRect(0, source.height, result.width, footer);
      context.fillStyle = this.theme === "light" ? "#253b4b" : "#c8dce9";
      context.font = "12px sans-serif";
      credits.forEach((credit, i) =>
        context.fillText(
          credit,
          10,
          source.height + 18 + i * 17,
          result.width - 20,
        ),
      );
    }
    return result.toDataURL("image/png");
  }
  dispose() {
    this.releaseResidentPlayback();
    this.hideTooltip();
    this.cancelPendingPick();
    if (this.disposed) return;
    this.setGlobeFlight(false);
    this.disposed = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.resourceTimer);
    this.idleUpdates?.dispose();
    this.idleUpdates = undefined;
    this.abort.abort();
    this.resizeObserver?.disconnect();
    this.stopFades();
    this.displayLayer?.dispose();
    this.resources?.dispose();
    this.gis?.dispose();
    this.trailOrder = [];
    this.trailBatches = [];
    this.box.remove();
    this.tooltip.remove();
    this.labels.domElement.remove();
    if (this.viewer && !this.viewer.isDestroyed()) this.viewer.destroy();
  }
}
