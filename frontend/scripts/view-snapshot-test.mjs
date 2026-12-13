import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript-js";
import { deferred, loadModule, parseSource, requireNode, transpile } from "./test-modules.mjs";
const ast = parseSource("main");
const source = ast.text;
const fn = (name) =>
  requireNode(ast, (n) => ts.isFunctionDeclaration(n) && n.name?.text === name).getText();
const init = (name) =>
  requireNode(ast,
    (n) => ts.isVariableDeclaration(n) && n.name.getText(ast) === name,
  ).initializer.getText(ast);
const { ViewportRefresh } = await loadModule("viewport-refresh"),
  { SceneTransitions } = await loadModule("scene-transitions"),
  { SnapshotRequests, buildSnapshotData } = await loadModule("view-snapshot"),
  { boundsOverlap } = await loadModule("geographic");
const display = {
  mode: "points",
  bloom: false,
  spatial_culling: false,
  cluster_pixels: 36,
  heat_radius: 20,
  heat_reference_zoom: null,
};
test("saving camera defaults keeps the playback pool but a changed scale invalidates it", () => {
  const identity = vm.runInNewContext(
    transpile([fn("sceneTimeScales"), fn("playbackIdentity"), "playbackIdentity"].join("\n")),
  );
  const key = scene => identity({
    workspace_id: "demo", count: 2, layers: [], filter: {}, scene,
  });
  const base = key({});
  assert.equal(key({ time_height: null, globe_time_scale: null }), base);
  assert.equal(key({ time_height: 2.8, globe_time_scale: 1, camera: { zoom: 2 } }), base);
  assert.notEqual(key({ time_height: 0 }), base);
  assert.notEqual(key({ globe_time_scale: 1.2 }), base);
  assert.notEqual(key({ globe_altitude: true }), base);
});

function model(revision = 1, render = true) {
  return {
    version: 1,
    snapshot: {
      workspace_id: "store-a:1",
      revision,
      name: "literal fixture",
      count: 3,
      visible: 3,
      selected_count: 1,
      selected: ["1"],
      filter: { selected_only: false, search: "", start: null, end: null },
      time_bounds: [0, 10],
      scene: {
        mode: "map",
        display: { ...display },
        entity_colors: {},
        measurement: {
          minimum: 0,
          maximum: 10,
          title: "Scale",
          unit: "",
          latest_per_entity: false,
        },
        globe_time: false,
        render_budget: 20000,
      },
      preferences: { basemap: "none" },
      entities: { literal: 3 },
      categories: {},
      views: [],
      groups: [],
      layers: [],
      lifecycle: {},
    },
    selected: ["1"],
    inspected: {},
    ...(render
      ? {
          render: {
            lod: false,
            rendered_count: 1,
            entities: ["literal"],
            points: [{ id: "1", lon: 1, lat: 2, time: 5, entity: 0 }],
          },
          geometries: { limited: false, features: [] },
        }
      : {}),
  };
}
function harness() {
  const requests = [],
    publications = [],
    errors = [],
    nodes = new Map(),
    initial = model().snapshot;
  const element = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        classList: { toggle() {} },
        checked: false,
        disabled: false,
        innerHTML: "",
        textContent: "",
        title: "",
      });
    return nodes.get(id);
  };
  const context = vm.createContext({
    buildSnapshotData,
    ViewportRefresh,
    boundsOverlap,
    SceneTransitions,
    Promise,
    setTimeout,
    clearTimeout,
    console,
    snapshot: initial,
    busy: 0,
    playbackPreparation: 1,
    entitySelectionIntents: new Map(),
    interactionGeneration: 0,
    currentDataIdentity: "",
    facetOrder: {},
    preparedPool: undefined,
    residentWindow() {},
    scheduleInteraction() {},
    tab: "inspect",
    mode: "map",
    snapshotRequests: new SnapshotRequests(),
    sceneSyncWork: Promise.resolve(),
    sceneSyncPending: false,
    cameraSaveWork: Promise.resolve(),
    flushSceneSync: async () => {},
    representationGoal: undefined,
    restoringScene: false,
    renderLOD: false,
    geometryLOD: false,
    renderedCount: 0,
    defaultDisplay: { ...display },
    displayOptions: { ...display },
    customEntityColors: {},
    renderBudget: 20000,
    focus: 0.5,
    displayPreserveFrame: false,
    playbackPreserveFrame: false,
    timeScrubbing: false,
    playTimer: undefined,
    overrideBounds: null,
    projectPath: null,
    preferences: {},
    terrainInfo: null,
    resources: false,
    tableWindows: { detached: false },
    gisTable: {},
    sceneTransitions: new SceneTransitions(),
    drainSceneEvents: async () => {},
    tables: {
      tableSerial: 0,
      tableOpen: false,
      page: 0,
      tableScopeKey: "",
      currentScopeKey() {
        return "";
      },
      resetTableScroll() {},
    },
    viewsPanel: {},
    welcome: { update() {} },
    measurementLegend: { update() {} },
    entityLegend: { element: {}, content: {} },
    lastLegendMarkup: undefined,
    sidebarFields: { render: async () => {} },
    document: { activeElement: null },
    $: element,
    setEntityColors() {},
    updateNavigationControls() {},
    setDateTimeDisplay: () => false,
    filterIntent: { desired: (filter) => filter, protects: () => false, flush: async () => {} },
    timeRange: { set() {} },
    time: String,
    entities() {},
    categories() {},
    histogram() {},
    layers() {},
    inspector: async () => {},
    table: async () => {},
    status() {},
    esc: String,
    mapsEnabled: () => false,
    loadRasters: async () => {},
    rebuildTerrain: async () => {},
    entityColor: () => "#123456",
    toast: (error) => errors.push(String(error)),
    decode: (packet) => packet.points,
    decodePacket: (packet) => packet,
    call: async () => {
      throw Error("unexpected direct Engine call");
    },
    editor: { acknowledgeScene() {} },
  });
  context.view = {
    resourceLimits: { maxPoints: 100000, arcVertices: 200000 },
    nativeSnapshots: true,
    ready: Promise.resolve(),
    gis: { sync: async () => {} },
    displayLayer: { active: false, packet: null },
    points: [],
    geometryFeatures: [],
    bounds: [-20, -10, 20, 10],
    lo: 0,
    hi: 10,
    globeTimeScale: 1,
    timeHeight: 2.8,
    theme: "dark",
    playback: false,
    setBasemap: async () => {},
    setReferenceVisible: () => {},
    mapZoom: () => 4,
    visibleDataBounds: () => null,
    visibleBounds: () => null,
    navigationIdle: async () => {},
    snapshotIdle: async () => {},
    requestSnapshot: async (args, intent) => {
      requests.push({ args, intent });
      return model();
    },
    publishSnapshot: async (m, application, accept) => {
      publications.push({ model: m, application, accept });
      if (!accept()) return { kind: "stale" };
      if (application.data) {
        context.view.points = [...application.data.points];
        context.view.geometryFeatures = [...application.data.geometries];
        context.view.bounds = [...application.data.studyBounds];
        [context.view.lo, context.view.hi] = application.data.timeBounds;
      }
      return { kind: "accepted", dataChanged: !!application.data };
    },
    setData() {
      throw Error("source published outside atomic application");
    },
    setSelection() {
      throw Error("selection published outside atomic application");
    },
    setMeasurement() {
      throw Error("measurement published outside atomic application");
    },
    setDisplayOptions() {
      throw Error("display published outside atomic application");
    },
    setGlobeTime() {
      throw Error("globe-time published outside atomic application");
    },
    rebuild() {
      throw Error("rebuild published outside atomic application");
    },
  };
  const names = [
    "bounds",
    "sceneTimeBounds",
    "snapshotApplication",
    "renderRequest",
    "loadInitialScene",
    "currentRenderIntent",
    "coversClusterViewport",
    "preparePlaybackSource",
    "configurePlaybackFade",
    "refresh",
    "runRefresh",
    "displayLevel",
    "queueRepresentation",
    "refreshViewportData",
    "runViewportData",
    "transitionIdle",
    "sceneIdle",
    "syncScene",
  ];
  vm.runInContext(
    transpile(
      names.map(fn).join("\n") +
        `\nviewportDataRefresh = ${init("viewportDataRefresh")};`,
    ),
    context,
  );
  return {
    context,
    requests,
    publications,
    errors,
    refresh: (...args) => context.refresh(...args),
    idle: () => context.sceneIdle(),
  };
}
const bounded = (promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(
        () => reject(Error("test detected a readiness self-await")),
        1000,
      );
      timer.unref?.();
    }),
  ]);

test("pause can discard a moving snapshot before decoding or publishing it", async () => {
  const h = harness(), c = h.context;
  const previous = c.snapshot;
  const preview = new AbortController();
  const original = c.view.requestSnapshot;
  c.view.requestSnapshot = async (_args, _intent, signal) => {
    assert.equal(signal, preview.signal);
    preview.abort();
    // A native read can still complete after cancellation.
    return { get render() { throw Error("decoded an obsolete preview"); } };
  };
  await h.refresh(true, false, false, preview.signal);
  assert.equal(h.publications.length, 0);
  assert.equal(c.snapshot, previous);
  c.view.requestSnapshot = original;
  await h.refresh();
  assert.equal(h.publications.length, 1);
  await bounded(h.idle());
});

test("actual initial refresh publishes one complete application and never aliases the offered model", async () => {
  const h = harness(),
    original = model();
  Object.freeze(original.snapshot);
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    return original;
  };
  await h.refresh();
  assert.equal(h.publications.length, 1);
  const { application, model: published } = h.publications[0];
  assert.equal(published, original);
  assert.notEqual(h.context.snapshot, original.snapshot);
  h.context.snapshot.revision = 2;
  assert.equal(original.snapshot.revision, 1);
  assert.equal(application.data.points[0].id, "1");
  assert.deepEqual([...application.selection], ["1"]);
  assert.equal(application.measurement.minimum, 0);
  assert.equal(application.display.mode, "points");
  assert.equal(application.focus, 0.5);
  assert(Object.isFrozen(application));
  assert(Object.isFrozen(application.data));
  assert(Object.isFrozen(application.data.studyBounds));
  assert.equal(h.requests[0].intent.lane, "refresh");
  assert.equal(h.requests[0].args.include_render, true);
});

test("pinned playback reuses scene extent and legend while updating evidence", async () => {
  const h = harness(), c = h.context;
  const writes = [];
  let reads = 0;
  c.entityLegend.content = { set innerHTML(value) { writes.push(value); } };
  c.view.requestSnapshot = async () => {
    const m = model(h.publications.length + 1);
    m.snapshot.scene.measurement = null;
    m.snapshot.entities.literal = m.snapshot.revision;
    m.geometries.features.push({
      get shape() { reads++; return { bounds: [-40, -20, 40, 20] }; },
    });
    return m;
  };
  c.playbackPreserveFrame = true;
  await h.refresh();
  await h.refresh();
  assert.equal(h.publications.length, 2);
  assert.deepEqual([...h.publications[1].application.data.studyBounds], [-20, -10, 20, 10]);
  assert.equal(reads, 0);
  assert.equal(writes.length, 1);
  c.entityColor = () => "#abcdef";
  c.playbackPreserveFrame = false;
  await h.refresh();
  assert.equal(reads, 1);
  assert(h.publications[2].application.data.studyBounds[0] < -40);
  assert.equal(writes.length, 2);
  assert.match(writes[1], /#abcdef/);
});

test("startup waits for saved mode before requesting its first full marker packet", async () => {
  const h = harness(), c = h.context;
  c.view.nativeSnapshots = false;
  const requests = [];
  c.view.requestSnapshot = async (args, intent) => {
    requests.push([intent.mode, args.include_render]);
    const m = model(5, args.include_render);
    m.snapshot.scene.mode = "globe";
    return m;
  };
  c.restoreScene = async (scene, revision) => {
    assert.equal(revision, 5);
    c.mode = scene.mode;
    await h.refresh(true, false);
  };
  await c.loadInitialScene();
  assert.deepEqual(requests, [["map", false], ["globe", true]]);
  assert.equal(h.publications[0].application.data, null);
  assert.equal(h.publications[1].application.data.points[0].id, "1");
});

test("reconfiguring an unchanged playback fade preserves only a confirmed scene revision", async () => {
  const {context: c} = harness();
  c.snapshot.scene = {playback_fade: true};
  const workspace = c.snapshot.workspace_id;
  let writes = 0, revision = c.snapshot.revision;
  c.view.playbackFadeAmount = 50;
  c.view.setPlaybackFade = value => { c.view.playbackFadeAmount = value; };
  c.updatePlaybackFadeControl = () => {};
  c.call = async () => ({revision});
  c.captureScene = () => c.snapshot.scene;
  c.syncScene = async () => { writes++; };
  await c.configurePlaybackFade(50, workspace);
  assert.equal(writes, 0);
  revision++;
  await c.configurePlaybackFade(50, workspace);
  assert.equal(writes, 1);
  revision = c.snapshot.revision;
  await c.configurePlaybackFade(75, workspace);
  assert.equal(writes, 2);
  await c.configurePlaybackFade(75, workspace);
  assert.equal(writes, 3);
  c.snapshot.scene.playback_fade_amount = 75;
  await c.configurePlaybackFade(75, workspace);
  assert.equal(writes, 3);
  c.call = async () => { throw Error("revision unavailable"); };
  await c.configurePlaybackFade(75, workspace);
  assert.equal(writes, 4);
});

test("Play reuses a settled full LOD publication only after checking its engine revision", async () => {
  const h = harness(), c = h.context;
  let revision = 1, renders = 0, reads = 0;
  c.view.requestSnapshot = async () => {
    renders++;
    const m = model(revision);
    m.render.lod = true;
    m.render.points[0].id = "18446744073709551614";
    return m;
  };
  c.call = async command => {
    assert.equal(command, "revision");
    reads++;
    return { revision };
  };
  await h.refresh();
  await c.preparePlaybackSource(1);
  assert.equal(reads, 1);
  assert.equal(renders, 1);
  assert.equal(c.view.points[0].id, "18446744073709551614");
  revision++;
  await c.preparePlaybackSource(1);
  assert.equal(c.snapshot.revision, 2);
  assert.equal(renders, 2);
  c.call = async () => { throw Error("revision unavailable"); };
  await c.preparePlaybackSource(1);
  assert.equal(renders, 3);
  c.snapshot.revision = ++revision;
  c.call = async () => ({ revision });
  await c.preparePlaybackSource(1);
  assert.equal(renders, 4, "a local camera ACK cannot retag a previous publication");
});

test("Play refreshes on uncertain UI, changed limits, cropped viewports or failed publications", async () => {
  const h = harness(), c = h.context;
  c.call = async () => ({ revision: 1 });
  await h.refresh();
  for (const [target, field] of [
    [c.view, "mapPanActive"], [c.viewsPanel, "liveOptions"],
    [c, "timeScrubbing"], [c, "sceneSyncPending"], [c.filterIntent, "active"], [c.view.displayLayer, "updating"],
  ]) {
    const before = h.requests.length;
    target[field] = true;
    await c.preparePlaybackSource(1);
    target[field] = false;
    assert.equal(h.requests.length, before + 1, field);
  }
  c.view.resourceLimits.maxPoints = 5000;
  let before = h.requests.length;
  await c.preparePlaybackSource(1);
  assert.equal(h.requests.length, before + 1);
  c.displayOptions.spatial_culling = true;
  await c.runViewportData([-1, -2, 1, 2], true);
  before = h.requests.length;
  await c.preparePlaybackSource(1);
  assert.equal(h.requests.length, before + 1);
  const publish = c.view.publishSnapshot;
  c.view.publishSnapshot = async () => { throw Error("rejected"); };
  await assert.rejects(h.refresh(), /rejected/);
  c.view.publishSnapshot = publish;
  before = h.requests.length;
  await c.preparePlaybackSource(1);
  assert.equal(h.requests.length, before + 1);
});

test("an unchanged full cluster viewport preserves Play's revision check and skips redundant reads", async () => {
  const h = harness(), c = h.context;
  const packet = { revision: 1, count: 3000, aggregated: true, bounds: [-8, -5, 6, 4], bins: [] };
  const request = c.view.requestSnapshot;
  c.view.requestSnapshot = async (...args) => {
    const m = await request(...args);
    Object.assign(m.snapshot, { count: packet.count, visible: packet.count, selected_count: 0, selected: [] });
    Object.assign(m.snapshot.scene.display, { mode: "auto", spatial_culling: true });
    return { ...m, selected: [], display: packet };
  };
  Object.assign(c.view.displayLayer, { active: true, replacesEvents: true, packet });
  await h.refresh();
  const full = [-9, -6, 7, 5];
  const reads = h.requests.length;
  let checks = 0;
  c.call = async command => {
    assert.equal(command, "revision");
    checks++;
    return { revision: 1 };
  };
  await c.runViewportData(full);
  await c.preparePlaybackSource(1);
  assert.equal(h.requests.length, reads);
  assert.equal(checks, 1);
  for (const [object, key, changed] of [
    [packet, "count", 1], [packet, "revision", 2], [packet, "bounds", null],
    [c.snapshot, "selected_count", 1], [c.view, "geometryFeatures", [{}]],
    [c.view, "mapPanActive", true], [c.view, "mapZoom", () => 7],
    [c.view.resourceLimits, "maxPoints", 5000], [c.displayOptions, "bloom", true],
  ]) {
    const previous = object[key];
    object[key] = changed;
    assert.equal(c.coversClusterViewport(full), false, key);
    object[key] = previous;
  }
  assert.equal(c.coversClusterViewport([175, -20, -175, 20]), false);
  assert.equal(c.coversClusterViewport([-7, -6, 7, 5]), false);
  await c.runViewportData(full, true, () => false, "metadata-reconcile");
  assert.equal(h.requests.length, reads + 1);
  // A cropped publication can no longer prove coverage of a wider viewport.
  assert.equal(c.coversClusterViewport(full), false);
});

test("a camera change or cancellation during the revision read cannot bless old work", async () => {
  const h = harness(), c = h.context;
  await h.refresh();
  c.call = async () => {
    c.cameraSaveWork = Promise.resolve();
    return { revision: 1 };
  };
  await c.preparePlaybackSource(1);
  assert.equal(h.requests.length, 2);
  c.call = async () => {
    c.playbackPreparation++;
    return { revision: 2 };
  };
  await c.preparePlaybackSource(1);
  assert.equal(h.requests.length, 2);
});

test("sidebar order survives time edits and expires on data, field, search and sort changes", async () => {
  const h = harness(), c = h.context;
  let revision = 1, stamped = true;
  c.view.requestSnapshot = async () => {
    const m = model(h.publications.length + 1);
    if (stamped) m.stamp = { store_id: "test", data_revision: revision };
    m.snapshot.filter.start = m.snapshot.revision;
    m.snapshot.entities = { Alpha2: revision, Alpha10: 2, Beta: 3 };
    return m;
  };
  vm.runInContext(transpile(`const facetCollator = ${init("facetCollator")};
    ${fn("sortedFacetRows")}`), c);
  const rows = (sort = "count-desc", search = "") =>
    c.sortedFacetRows("entity", c.snapshot.facets?.entity.counts ?? c.snapshot.entities, sort, search);
  await h.refresh();
  const original = rows();
  assert.deepEqual(Array.from(original, r => r[0]), ["Beta", "Alpha10", "Alpha2"]);
  await h.refresh();
  assert.equal(rows(), original);
  assert.equal(rows("name-asc")[0][0], "Alpha2");
  assert.equal(rows("name-asc", "ALPHA").length, 2);
  c.snapshot.facets = { entity: { field: "team", counts: { Alpha: 4 } } };
  assert.equal(rows("name-asc", "alpha")[0][0], "Alpha");
  await h.refresh();
  const beforeData = rows();
  revision = 4;
  await h.refresh();
  assert.notEqual(rows(), beforeData);
  assert.equal(rows()[0][0], "Alpha2");
  stamped = false;
  await h.refresh();
  const unstamped = rows();
  await h.refresh();
  assert.notEqual(rows(), unstamped);
});

test("delayed snapshots update counts without rewinding playback or scrub controls", async () => {
  const h = harness(), c = h.context;
  const bins = [], rail = [], handles = [], windows = [];
  c.timeRange = { set: (...args) => handles.push(args), label: "live window" };
  c.timeRail = { update: (...args) => rail.push(args) };
  c.timeHistogram = {
    setData: (counts) => bins.push(counts[0]),
    setWindow: (...args) => windows.push(args),
  };
  c.rangeLabel = {};
  c.displayTime = String;
  c.view.requestSnapshot = async () => {
    const m = model(bins.length + 1);
    m.snapshot.histogram = [m.snapshot.revision];
    m.snapshot.selected_histogram = [0];
    m.snapshot.filter.start = 1;
    m.snapshot.filter.end = 4;
    return m;
  };
  vm.runInContext(transpile(fn("histogram") + "\n" + fn("paintLiveTimeWindow")), c);
  c.playTimer = 1;
  c.paintLiveTimeWindow(0, 10, 0.3, 0.7);
  await h.refresh();
  c.playTimer = undefined;
  c.timeScrubbing = true;
  await h.refresh();
  assert.deepEqual(bins, [1, 2]);
  assert.deepEqual(rail, [[0, 10, 3, 7, true]]);
  assert.deepEqual(windows, [[0.3, 0.7, 0.5]]);
  assert.equal(c.rangeLabel.textContent, "live window");
  assert.equal(handles.length, 0);
  c.timeScrubbing = false;
  await h.refresh();
  assert.deepEqual(rail[1], [0, 10, 1, 4, true]);
  assert.deepEqual(windows[1], [0.1, 0.4, 0.5]);
  assert.equal(c.rangeLabel.textContent, "1 — 4 UTC");
  assert.equal(handles.length, 1);
});

test("held old inspector cannot publish after a newer full refresh has accepted", async () => {
  const h = harness(),
    held = deferred(),
    entered = deferred();
  let count = 0;
  h.context.view.requestSnapshot = async () => model(++count);
  h.context.inspector = async () => {
    if (count === 1) {
      entered.resolve();
      await held.promise;
    }
  };
  const old = h.refresh();
  await entered.promise;
  await h.refresh();
  held.resolve();
  await old;
  assert.equal(h.publications.length, 1);
  assert.equal(h.publications[0].model.snapshot.revision, 2);
});

test("snapshot data preserves packed entity indices and adds each geometry-only name once", () => {
  const features = [
    { entity: "packed" },
    { entity: "geometry" },
    { entity: "geometry" },
  ];
  const study = [-12, -5, 19, 7];
  const time = [10, 20];
  const data = buildSnapshotData([{ id: "1", entity: 1 }], ["other", "packed"], features, study, time);
  assert.deepEqual(data.names, ["other", "packed", "geometry"]);
  assert.equal(data.names[data.points[0].entity], "packed");
  assert.deepEqual(data.geometries, features);
  study[0] = 0;
  time[0] = 0;
  assert.deepEqual(data.studyBounds, [-12, -5, 19, 7]);
  assert.deepEqual(data.timeBounds, [10, 20]);
  assert(Object.isFrozen(data.geometries));
});

test("changed metadata requests full evidence at latest actual scope while preserving study bounds", async () => {
  const h = harness();
  await h.refresh();
  const study = [...h.context.view.bounds];
  h.publications.length = 0;
  h.context.view.publishSnapshot = async (m, app, accept) => {
    h.publications.push({ model: m, application: app });
    return {
      kind: app.data ? "accepted" : "needs-representation",
      dataChanged: !!app.data,
    };
  };
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    return model(2, args.include_render);
  };
  h.context.displayOptions.spatial_culling = true;
  const metadata = model(2, false);
  metadata.snapshot.scene.display.spatial_culling = true;
  let first = true;
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    if (first) {
      first = false;
      return metadata;
    }
    return model(2);
  };
  await h.refresh(false);
  h.context.view.visibleDataBounds = () => [5, 6, 7, 8];
  await bounded(h.idle());
  const request = h.requests.at(-1);
  assert.equal(request.args.include_render, true);
  assert.equal(request.intent.lane, "metadata-reconcile");
  assert.deepEqual([...request.args.bounds], [5, 6, 7, 8]);
  assert.deepEqual(
    [...h.publications.at(-1).application.data.studyBounds],
    study,
  );
  assert.equal(h.publications[0].application.data, null);
});

test("movement queued during held initial read waits for its accepted refresh then derives current bounds", async () => {
  const h = harness(),
    gate = deferred(),
    entered = deferred();
  let reads = 0;
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    if (++reads === 1) {
      entered.resolve();
      await gate.promise;
    }
    const value = model();
    value.snapshot.scene.display.spatial_culling = true;
    return value;
  };
  const initial = h.refresh();
  await entered.promise;
  h.context.displayOptions.spatial_culling = true;
  const pending = h.context.refreshViewportData([1, 1, 2, 2]);
  await Promise.resolve();
  assert.equal(reads, 1);
  h.context.view.visibleDataBounds = () => [8, 8, 9, 9];
  gate.resolve();
  await initial;
  await bounded(pending);
  assert.equal(reads, 2);
  assert.deepEqual([...h.requests.at(-1).args.bounds], [8, 8, 9, 9]);
});

test("each latest-goal caller waits its own publication and obsolete active query cannot win", async () => {
  const h = harness();
  await h.refresh();
  h.context.displayOptions.spatial_culling = true;
  const first = deferred(),
    second = deferred(),
    entered = deferred();
  let reads = 0;
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    if (++reads === 1) {
      entered.resolve();
      await first.promise;
    } else await second.promise;
    return model();
  };
  h.context.view.visibleDataBounds = () => [1, 1, 2, 2];
  const a = h.context.refreshViewportData();
  await entered.promise;
  h.context.view.visibleDataBounds = () => [3, 3, 4, 4];
  let done = false;
  const b = h.context.refreshViewportData().then(() => {
    done = true;
  });
  first.resolve();
  await a;
  await Promise.resolve();
  assert.equal(done, false);
  second.resolve();
  await bounded(b);
  assert.deepEqual([...h.requests.at(-1).args.bounds], [3, 3, 4, 4]);
  assert.equal(
    h.publications.length,
    2,
    "only initial and newest complete query publish",
  );
});

for (const scenario of [
  "overlap",
  "date line",
  "disjoint",
  "released pointer",
  "canceled",
  "new filter revision",
  "forced reconciliation",
]) {
  test(`a slow streamed Map pan handles ${scenario} without publishing invalid results`, async () => {
    const h = harness();
    await h.refresh();
    h.context.displayOptions.spatial_culling = true;
    h.context.view.mapPanActive = true;
    let visible = scenario === "date line" ? [170, 1, -175, 3] : [1, 1, 3, 3];
    h.context.view.visibleDataBounds = () => visible;
    const first = deferred(), second = deferred(), entered = deferred();
    const originalRevision = h.context.snapshot.revision;
    let reads = 0;
    h.context.view.requestSnapshot = async (args, intent) => {
      h.requests.push({ args, intent });
      if (++reads === 1) {
        entered.resolve();
        await first.promise;
        return model(originalRevision);
      }
      await second.promise;
      return model(h.context.snapshot.revision);
    };
    const a = h.context.refreshViewportData();
    await entered.promise;
    visible = scenario === "date line" ? [-178, 1, -160, 3] :
      scenario === "disjoint" ? [4, 1, 6, 3] : [2, 1, 4, 3];
    if (scenario === "released pointer") h.context.view.mapPanActive = false;
    if (scenario === "canceled") h.context.viewportDataRefresh.cancel();
    if (scenario === "new filter revision")
      h.context.snapshot = { ...h.context.snapshot, revision: originalRevision + 1 };
    if (scenario === "forced reconciliation")
      h.context.queueRepresentation("metadata-reconcile", true);
    const b = h.context.refreshViewportData();
    first.resolve();
    await bounded(a);
    const progressive = scenario === "overlap" || scenario === "date line";
    assert.equal(h.publications.length, progressive ? 2 : 1);
    second.resolve();
    await bounded(b);
    assert.deepEqual([...h.requests.at(-1).args.bounds], visible);
    assert.equal(h.publications.length, progressive ? 3 : 2);
  });
}

test("failed query settles failed ticket and a later force request succeeds without LOD or bounds", async () => {
  const h = harness();
  await h.refresh();
  let fail = true;
  h.context.view.requestSnapshot = async () => {
    if (fail) throw Error("UNAVAILABLE: deliberate query failure");
    return model();
  };
  const ticket = h.context.queueRepresentation("metadata-reconcile", true);
  await h.context.viewportDataRefresh.flush();
  const outcome = await ticket.done;
  assert.equal(outcome.kind, "failed");
  assert.match(String(outcome.error), /deliberate/);
  fail = false;
  const retry = h.context.queueRepresentation("metadata-reconcile", true);
  await h.context.viewportDataRefresh.flush();
  assert.equal((await retry.done).kind, "accepted");
});

test("outer idle includes held publication and leaf is checked only after candidate acceptance", async () => {
  const h = harness(),
    gate = deferred(),
    entered = deferred();
  let accepted = false;
  h.context.view.publishSnapshot = async () => {
    entered.resolve();
    await gate.promise;
    accepted = true;
    return { kind: "accepted", dataChanged: true };
  };
  h.context.view.snapshotIdle = async () =>
    assert(
      accepted,
      "leaf cannot be called before the pending publication completes",
    );
  const refresh = h.refresh();
  await entered.promise;
  let idle = false;
  const ready = h.idle().then(() => {
    idle = true;
  });
  await Promise.resolve();
  assert.equal(idle, false);
  gate.resolve();
  await refresh;
  await bounded(ready);
});

test("real camera-save ACK forces new evidence with no LOD/bounds and aggregate does not await itself", async () => {
  const h = harness();
  await h.refresh();
  const gate = deferred(),
    entered = deferred();
  let nextRevision = 1;
  h.context.call = async (name, args) => {
    assert.equal(name, "scene_sync");
    entered.resolve();
    await gate.promise;
    return { revision: ++nextRevision };
  };
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    return model(nextRevision);
  };
  h.context.captureScene = () => ({ mode: "map" });
  h.context.clearTimeout = () => {};
  h.context.setTimeout = () => 1;
  const start = source.indexOf("let syncTimer:"),
    end = source.indexOf("let eventTimer:", start);
  vm.runInContext(transpile(source.slice(start, end)), h.context);
  h.context.view.onSceneChange();
  const ready = h.idle();
  await entered.promise;
  gate.resolve();
  await bounded(ready);
  assert.equal(h.context.snapshot.revision, 2);
  assert.equal(h.requests.at(-1).intent.lane, "metadata-reconcile");
  assert.equal(h.publications.at(-1).model.snapshot.revision, 2);
  assert.equal(h.requests.at(-1).args.bounds, undefined);
  assert.equal(h.requests.at(-1).args.include_render, true);
});

const classicAst = parseSource("view");
const classicMethod = (name) =>
  requireNode(classicAst, (n) => ts.isMethodDeclaration(n) && n.name.getText() === name).getText(classicAst);
test("cluster preparation only combines cheap default-budget stages and drops superseded work", async () => {
  let elapsed = 0, frames = 0, edges = 0;
  const context = vm.createContext({
    performance: { now: () => elapsed },
    nextPlaybackFrame: async () => { frames++; },
    orderedTrails: points => points.slice().sort((a, b) => a.time - b.time),
    trailEdges: () => { edges++; return []; },
  });
  vm.runInContext(transpile(`class Actual { ${classicMethod("prepareClusterTrails")} };
    view = new Actual();`), context);
  const view = Object.assign(context.view, {
    mode: "map", playback: true, selected: new Set(), clusterTrails: new WeakMap(),
    displayLayer: { replacesEvents: true }, display: { show_tracks: true },
    mapProjector: () => true, trailProjector() {}, trailPose: () => ({ key: "pose", matrix: [] }),
  });
  for (const [count, cost, expectedFrames] of [[10000, 1, 2], [20000, 4, 3], [20001, 1, 3]]) {
    frames = 0;
    const points = Array.from({ length: count }, (_, i) => ({ id: String(i), time: count - i }));
    points[0].id = "18446744073709551615";
    let clock = 0;
    context.performance.now = () => (clock++ ? cost : 0);
    const byId = new Map(points.map(p => [p.id, p]));
    await view.prepareClusterTrails({ points, byId }, () => true);
    const plan = view.clusterTrails.get(points);
    assert.equal(frames, expectedFrames);
    assert.equal(plan.byId, byId);
    assert.equal(plan.byId.size, count);
    assert.equal(plan.byId.get("18446744073709551615"), points[0]);
    assert.equal(plan.sorted.at(-1), points[0]);
    frames = 0;
    const stale = points.slice();
    let checks = 0;
    await view.prepareClusterTrails({ points: stale, byId }, () => ++checks < 2);
    assert(!view.clusterTrails.has(stale));
  }
  assert.equal(edges, 3);
  view.playback = false;
  frames = 0;
  const points = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), time: i }));
  const byId = new Map(points.map(p => [p.id, p]));
  await view.prepareClusterTrails({ points, byId }, () => true, true);
  assert.equal(frames, 0);
  const paused = view.clusterTrails.get(points);
  assert.equal(paused.byId, byId);
  assert.equal(paused.current(), true);
  view.playback = true;
  assert.equal(paused.current(), false);
});
test("Play reuses an in-flight navigation decode without uploading the cropped frame", async () => {
  const decodeGate = deferred(), uploads = [];
  let reads = 0;
  const view = {
    lo: 1, hi: 3, resourceLimits: { name: "full" },
    residentPlaybackReason: () => undefined, canSmoothHeatmap: () => false,
    async beginResidentPlayback(points, _names, bounds, accepted) {
      assert.equal(accepted(), true);
      uploads.push([points.length, ...bounds]);
      return true;
    },
    setSelection() {},
  };
  const context = vm.createContext({
    view, mode: "space-time", smoothPlaybackEnabled: true, playbackPreparing: false,
    snapshot: { count: 3, revision: 1, filter: { start: 1, end: 3 }, time_bounds: [0, 10] },
    playbackIdentity: () => "same", currentDataIdentity: "source", interactionGeneration: 0,
    call: async () => { reads++; return decodeGate.promise; }, decode: (pack) => pack.points,
    scheduleInteraction() {}, residentWindow() {}, interactionRecovery: false,
  });
  vm.runInContext(transpile(`
    let preparedPool, interactionWork, interactionBlocked, interactionRetry, residentIdentity,
        residentPurpose, residentTimeFilter, residentDataIdentity, graphicsStatus;
    ${fn("prepareInteraction")}
  `), context);
  const navigation = context.prepareInteraction("navigation");
  context.playbackPreparing = true;
  const play = context.prepareInteraction("playback");
  decodeGate.resolve({ points: [{ time: 1 }, { time: 2 }, { time: 8 }], entities: ["A"] });
  assert.equal(await navigation, false);
  assert.equal(await play, true);
  assert.equal(reads, 1);
  assert.deepEqual(uploads, [[3, 0, 10]]);
});

test("clock previews once per frame and pause submits the latest window behind a slow write", async () => {
  const { PlaybackWindow } = await loadModule("playback-window");
  const { FilterIntent } = await loadModule("filter-intent");
  const writes = [], windows = [], gate = deferred();
  const snapshot = model().snapshot;
  Object.assign(snapshot.filter, { start: 2, end: 5 });
  const filterIntent = new FilterIntent(
    async () => ({ filter: snapshot.filter, revision: snapshot.revision, workspace: snapshot.workspace_id }),
    async filter => {
      writes.push([filter.start, filter.end]);
      await gate.promise;
      snapshot.filter = filter;
      snapshot.revision++;
    },
    async () => {},
    () => snapshot.workspace_id,
  );
  let tick;
  const c = vm.createContext({
    snapshot, filterIntent, PlaybackWindow, mode: "map", focus: 0.5, busy: false,
    PlaybackClock: class { seconds(ms) { return ms / 1000; } },
    playbackSpeed: { value: 1 }, playbackIncrement: { value: 1 }, performance: { now: () => 0 },
    playbackPreparation: 0, playbackPreparing: false, smoothPlaybackEnabled: false,
    playbackUpdating: false, interactionRecovery: false, playTimer: undefined,
    requestAnimationFrame(frame) { tick = frame; return 1; }, cancelAnimationFrame() {},
    view: {
      playbackRefreshMs: 100, playbackFadeAmount: 50, playbackHistorySpan: 1,
      setPlayback() {}, residentPlaybackWindow(start, end) { windows.push([start, end]); },
    },
    preparePlaybackSource() {}, updateTimeFocus() {}, timeRange: { set() {} },
    paintLiveTimeWindow() {}, icon: () => "", $: () => ({}), scheduleInteraction() {},
  });
  vm.runInContext(transpile(`
    let playbackStopping, playbackHistory, playbackWindow, playbackClock, playbackPreserveFrame, playbackRead,
        residentIdentity, graphicsStatus;
    ${fn("timeWindow")}
    ${fn("togglePlayback")}
  `), c);
  await c.togglePlayback();
  for (const now of [1000, 1050, 2000]) tick(now);
  assert.equal(windows.length, 3);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], windows[0]);
  const pause = c.togglePlayback();
  gate.resolve();
  await bounded(pause);
  assert.equal(c.playTimer, undefined);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], windows[2]);
  assert.deepEqual(writes[1], [4, 7]);
});

test("cluster refresh pacing follows publication cost and preserves the resident clock", () => {
  const getter = requireNode(classicAst, n => ts.isGetAccessorDeclaration(n) &&
    n.name.getText() === "playbackRefreshMs").getText(classicAst);
  const context = vm.createContext({});
  vm.runInContext(transpile(`class Actual { ${getter} }; view = new Actual();`), context);
  const {view} = context;
  for (const [cost, expected] of [[0, 50], [20, 100], [60, 300], [300, 400]]) {
    view.clusterCost = cost;
    assert.equal(view.playbackRefreshMs, expected);
  }
  view.stagedClusterPlayback = true;
  view.clusterCost = 15;
  assert.equal(view.playbackRefreshMs, 270);
  view.clusterCost = 65;
  assert.equal(view.playbackRefreshMs, 325);
  view.smoothPlaybackActive = true;
  assert.equal(view.playbackRefreshMs, 250);
  view.residentPlaybackActive = true;
  assert.equal(view.playbackRefreshMs, 100);
  view.residentEffectsActive = true;
  view.display = { mode: "points", bloom: true };
  assert.equal(view.playbackRefreshMs, 140);
  view.display.mode = "heatmap";
  assert.equal(view.playbackRefreshMs, 250);
  view.displayLayer = { fastGroundEffects: true };
  assert.equal(view.playbackRefreshMs, 100);
  view.displayLayer.fastGroundEffects = false;
  assert.equal(view.playbackRefreshMs, 250);
});

test("classic wrapper preserves data/effects/selection order and uses original Engine request", async () => {
  const calls = [],
    context = vm.createContext({
      performance,
      call: async (name, args) => {
        calls.push(name);
        return args;
      },
    });
  vm.runInContext(
    transpile(
      `class Actual { ${classicMethod("requestSnapshot")} ${classicMethod("publishSnapshot")} }; actual = Actual.prototype;`,
    ),
    context,
  );
  const owner = {
    ready: Promise.resolve(),
    disposed: false,
    setMeasurement: () => calls.push("measurement"),
    setDisplayOptions: () => calls.push("display"),
    setGlobeTime: () => calls.push("globe"),
    setGlobeAltitude: () => calls.push("altitude"),
    setTimeAltitude: () => calls.push("time-altitude"),
    setTheme: () => calls.push("theme"),
    rebuild: () => calls.push("rebuild"),
    setData: async () => {
      calls.push("data");
      return true;
    },
    setFocus: () => calls.push("focus"),
    displayLayer: { updating: false, set: async () => calls.push("effects") },
    rebuildTrails: () => calls.push("trails"),
    setSelection: () => calls.push("selection"),
  };
  const m = model(),
    h = harness(),
    data = {
      points: [],
      names: [],
      studyBounds: [0, 0, 1, 1],
      timeBounds: [0, 10],
      geometries: [],
    };
  const app = h.context.snapshotApplication(m, data);
  const result = await context.actual.publishSnapshot.call(
    owner,
    m,
    app,
    () => true,
  );
  assert.equal(result.kind, "accepted");
  assert.deepEqual(calls, [
    "measurement",
    "display",
    "globe",
    "altitude",
    "time-altitude",
    "theme",
    "data",
    "focus",
    "effects",
    "trails",
    "selection",
  ]);
  const args = { version: 1, generation: "literal" };
  assert.equal(await context.actual.requestSnapshot(args, {}), args);
  assert.equal(calls.at(-1), "view_snapshot_v1");
});

test("a current stale publication queues replacement evidence instead of silently becoming ready", async () => {
  const h = harness();
  let attempts = 0;
  h.context.view.publishSnapshot = async (m, app) => {
    h.publications.push({ model: m, application: app });
    return ++attempts === 1
      ? { kind: "stale" }
      : { kind: "accepted", dataChanged: true };
  };
  await h.refresh();
  assert.equal(attempts, 1);
  await bounded(h.idle());
  assert.equal(attempts, 2);
  assert.equal(h.requests.at(-1).intent.lane, "metadata-reconcile");
});

test("actual scope is read after navigation settles, not from the queued rectangle", async () => {
  const h = harness();
  await h.refresh();
  h.context.displayOptions.spatial_culling = true;
  const entered = deferred(),
    gate = deferred();
  h.context.view.navigationIdle = async () => {
    entered.resolve();
    await gate.promise;
  };
  h.context.view.visibleDataBounds = () => [1, 1, 2, 2];
  const work = h.context.refreshViewportData([0, 0, 1, 1]);
  await entered.promise;
  h.context.view.visibleDataBounds = () => [8, 8, 9, 9];
  gate.resolve();
  await bounded(work);
  assert.deepEqual([...h.requests.at(-1).args.bounds], [8, 8, 9, 9]);
});

test("unchanged metadata can finish without a geometry query and retains the current effect packet", async () => {
  const h = harness();
  await h.refresh();
  const packet = { marker: "accepted-original-display-packet" };
  h.context.view.displayLayer.packet = packet;
  h.context.view.requestSnapshot = async (args, intent) => {
    h.requests.push({ args, intent });
    return model(1, false);
  };
  const before = h.requests.length;
  await h.refresh(false);
  await bounded(h.idle());
  assert.equal(h.requests.length, before + 1);
  assert.equal(h.publications.at(-1).application.data, null);
  assert.equal(h.publications.at(-1).application.displayPacket, packet);
});

test("outer readiness follows a replacement queued while the leaf reports unavailable", async () => {
  const h = harness();
  await h.refresh();
  let checks = 0;
  h.context.view.snapshotIdle = async () => {
    if (++checks === 1) {
      h.context.queueRepresentation("metadata-reconcile", true);
      throw Error("UNAVAILABLE: superseded leaf");
    }
  };
  await bounded(h.idle());
  assert.equal(checks, 2);
  assert.equal(h.requests.at(-1).intent.lane, "metadata-reconcile");
});

test("a stable unaccepted leaf remains unavailable, rather than returning false readiness", async () => {
  const h = harness();
  await h.refresh();
  h.context.view.snapshotIdle = async () => {
    throw Error("UNAVAILABLE: no accepted current representation");
  };
  await assert.rejects(bounded(h.idle()), /no accepted current representation/);
});

test("superseded native request Abort preserves the original silent generation-drop behavior and latest readiness", async () => {
  const h = harness(),
    oldGate = deferred(),
    oldEntered = deferred(),
    newGate = deferred(),
    newEntered = deferred();
  let reads = 0;
  h.context.view.requestSnapshot = async () => {
    if (++reads === 1) {
      oldEntered.resolve();
      return oldGate.promise;
    }
    newEntered.resolve();
    await newGate.promise;
    return model(2);
  };
  const old = h.refresh().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  await oldEntered.promise;
  const newest = h.refresh();
  await newEntered.promise;
  let ready = false;
  const idle = h.idle().then(() => {
    ready = true;
  });
  const abort = Error("Snapshot intention was superseded");
  abort.name = "AbortError";
  oldGate.reject(abort);
  const previous = await old;
  await Promise.resolve();
  assert.equal(
    ready,
    false,
    "obsolete completion cannot make latest work ready",
  );
  newGate.resolve();
  await newest;
  await bounded(idle);
  assert.equal(
    previous.ok,
    true,
    "only a proven obsolete Abort must resolve like the original generation guard",
  );
  assert.equal(h.publications.length, 1);
  assert.equal(h.publications[0].model.snapshot.revision, 2);
});

test("stable current request Abort remains rejected and unavailable", async () => {
  const h = harness();
  const abort = Error("Snapshot transport disposed");
  abort.name = "AbortError";
  h.context.view.requestSnapshot = async () => {
    throw abort;
  };
  h.context.view.snapshotIdle = async () => {
    throw Error("UNAVAILABLE: no accepted current representation");
  };
  await assert.rejects(h.refresh(), (error) => error === abort);
  assert.equal(h.publications.length, 0);
  await assert.rejects(bounded(h.idle()), /no accepted current representation/);
});

test("a superseded ordinary query failure retains classic error propagation", async () => {
  const h = harness(),
    gate = deferred(),
    entered = deferred();
  let reads = 0;
  h.context.view.requestSnapshot = async () => {
    if (++reads === 1) {
      entered.resolve();
      return gate.promise;
    }
    return model(2);
  };
  const previous = h.refresh().then(
    () => undefined,
    (error) => error,
  );
  await entered.promise;
  await h.refresh();
  const failure = Error("OPERATION_FAILED: original Engine failure");
  gate.reject(failure);
  assert.equal(await previous, failure);
  assert.equal(h.publications.length, 1);
  await bounded(h.idle());
});

test("actual Globe slider persists its frozen desired values after an old canonical application during the prerequisite", async () => {
  const h = harness(),
    entered = deferred(),
    gate = deferred(),
    writes = [];
  let aggregate = 0;
  h.context.mode = "globe";
  h.context.globeElevationWork = Promise.resolve();
  h.context.globeElevationGeneration = 0;
  h.context.input = () => "2";
  h.context.globeElevationScale = (value) => value;
  h.context.view.setGlobeTime = (enabled, scale) => {
    h.context.view.globeTime = enabled;
    h.context.view.globeTimeScale = scale;
  };
  h.context.captureScene = () => ({
    mode: "globe",
    globe_time: h.context.view.globeTime,
    globe_time_scale: h.context.view.globeTimeScale,
  });
  const prerequisite = async () => {
    entered.resolve();
    await gate.promise;
  };
  h.context.transitionIdle = prerequisite;
  h.context.sceneIdle = async () => {
    aggregate++;
    await prerequisite();
  };
  h.context.syncScene = async (scene, _, workspace) => {
    writes.push({ scene, workspace });
    return { revision: 2 };
  };
  h.context.refresh = async () => {};
  h.context.refreshViewportData = async () => {};
  const handler = requireNode(ast,
    (n) =>
      ts.isCallExpression(n) &&
      n.expression.getText(ast) === '$("#globe-time-height").addEventListener',
  ).arguments[1].getText(ast);
  vm.runInContext(transpile(`globeInput = ${handler};`), h.context);
  h.context.globeInput();
  await entered.promise;
  const old = model();
  old.snapshot.scene.globe_time = false;
  old.snapshot.scene.globe_time_scale = 1;
  const application = h.context.snapshotApplication(old, null);
  h.context.view.setGlobeTime(
    application.globeTime,
    application.globeTimeScale,
  );
  gate.resolve();
  await bounded(h.context.globeElevationWork);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].scene.globe_time, true);
  assert.equal(writes[0].scene.globe_time_scale, 2);
  assert.equal(writes[0].workspace, "store-a:1");
  assert.equal(
    aggregate,
    0,
    "unpersisted intent must not await aggregate reconciliation",
  );
  assert.equal(
    application.globeTimeScale,
    1,
    "old publication uses its canonical scale, not mutable user intent",
  );
});

test("Globe input retains originating workspace and genuine persistence conflicts remain errors", async () => {
  for (const replace of [false, true]) {
    const h = harness(),
      entered = deferred(),
      gate = deferred();
    let writes = 0;
    h.context.mode = "globe";
    h.context.globeElevationWork = Promise.resolve();
    h.context.globeElevationGeneration = 0;
    h.context.input = () => "2";
    h.context.globeElevationScale = (value) => value;
    h.context.view.setGlobeTime = () => {};
    h.context.captureScene = () => ({ mode: "globe" });
    h.context.transitionIdle = async () => {
      entered.resolve();
      await gate.promise;
    };
    h.context.syncScene = async (_scene, _revision, workspace) => {
      writes++;
      assert.equal(workspace, "store-a:1");
      throw Error("CONFLICT: real persistence conflict");
    };
    const handler = requireNode(ast,
      (n) =>
        ts.isCallExpression(n) &&
        n.expression.getText(ast) ===
          '$("#globe-time-height").addEventListener',
    ).arguments[1].getText(ast);
    vm.runInContext(transpile(`globeInput = ${handler};`), h.context);
    h.context.globeInput();
    await entered.promise;
    if (replace) h.context.snapshot.workspace_id = "store-a:2";
    gate.resolve();
    await bounded(h.context.globeElevationWork);
    assert.equal(writes, replace ? 0 : 1);
    assert.equal(h.errors.length, replace ? 0 : 1);
    if (!replace) assert.match(h.errors[0], /real persistence conflict/);
  }
});
