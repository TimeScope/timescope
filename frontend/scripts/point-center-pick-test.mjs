import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./test-modules.mjs";

const { centerEvent } = await loadModule("point-center-pick");
const viewport = { width: 101, height: 101, scaleX: 1, scaleY: 1, pixelRatio: 1 };
const map = (x, y) => ({ x, y });

function pick(rows, options = {}, x = 50.1, y = 50.8) {
  const points = rows.map((row, i) => ({ id: String(i), lon: 50.5 + (row.dx ?? 0), lat: 50.5 }));
  const glyphs = rows.map((row, i) => ({
    id: { kind: "event", id: points[i].id }, show: true,
    color: { alpha: 1 }, outlineColor: { alpha: 1 },
    pixelSize: 8, outlineWidth: 1, ...row,
  }));
  return centerEvent(x, y, { get: i => glyphs[i] }, points, { ...viewport, map, ...options });
}

test("flat picks preserve draw order within the opaque and translucent passes", () => {
  assert.equal(pick([{}, {}, { show: false }]), "1");
  assert.equal(pick([{ dx: 5 }, {}]), "0");
  assert.equal(pick([{ dx: 5 }, { dx: 6 }, {}]), "1");
  assert.equal(pick([{ dx: 6.5 }, { dx: 5 }, {}]), "1");
  assert.equal(pick([{ dx: 5 }, { dx: 6.5 }, {}]), undefined);
});

test("edge pixels, misses, stale orders and unsupported styles need a GPU pick", () => {
  for (const dx of [4.58, 6.4, 6.6, 9, NaN]) assert.equal(pick([{ dx }]), undefined);
  assert.equal(pick([{}, { id: { kind: "event", id: "other" } }]), undefined);
  assert.equal(pick([{ id: { kind: "cluster", id: "0" } }]), undefined);
  assert.equal(pick([{ color: { alpha: 0.5 } }]), undefined);
  assert.equal(pick([{ outlineColor: { alpha: 0.8 } }]), undefined);
  assert.equal(pick([{}], { map: () => undefined }), undefined);
  assert.equal(pick([{}], { pixelRatio: 0 }), undefined);
  assert.equal(pick([{}], {}, -1), undefined);
});

test("the hit test rounds to the drawing buffer pixel before evaluating the point radius", () => {
  const scaled = { scaleX: 2, scaleY: 1.5, pixelRatio: 2, width: 202, height: 152 };
  // Center is (100.5, 75.5). The first probe lands just inside the 11.5 pixel radius.
  assert.equal(pick([{ dx: 5.4 }], scaled, 50.01, 50.33), "0");
  assert.equal(pick([{ dx: 5.5 }], scaled, 50.49, 50.43), undefined);
  assert.equal(pick([{ dx: 5.4 }], { ...scaled, pixelRatio: 1 }, 50.01, 50.33), undefined);
});

const matrix = Array(16).fill(0);
matrix[3] = -1;
matrix[15] = 8000000;
matrix[4] = 1;
const globe = { map: undefined, matrix, camera: { x: 8000000, y: 0, z: 0 } };
const at = (x, y = 0) => ({ position: { x, y, z: 0 } });
test("globe coverage uses frontmost depth including translucent edges", () => {
  const near = at(6378137, 160000), far = at(6377000);
  assert.equal(pick([near, far], globe), "0");
  assert.equal(pick([far, near], globe), "1");
  assert.equal(pick([near, at(6378100)], globe), undefined);
  assert.equal(pick([near, near], globe), undefined);
});

test("close, occluded and near-horizon globe points stay on the GPU", () => {
  assert.equal(pick([at(7999999)], globe), undefined);
  assert.equal(pick([at(-6378137)], globe), undefined);
  assert.equal(pick([at(6378137)], { ...globe, camera: { x: 6378140, y: 0, z: 0 } }), undefined);
});

function timePick(rows, stems = true, options = {}) {
  // Synthetic oblique Columbus camera. Each marker is at the specified
  // pixel offset, and its ground projection is to its left.
  const m = Array(16).fill(0);
  m[0] = m[4] = m[9] = 1;
  m[3] = -1;
  m[12] = -2;
  const distance = options.distance ?? 200000;
  m[15] = distance + 2;
  const time = { base: 2, metersPerDegree: 10000, elevation: t => t, minDepth: 100000, stems, ...options };
  const points = rows.map(({ dx = 0, dy = 0, height = 20000, inferred = false }, i) => {
    const scale = (distance - height) / 50.5;
    return {
      id: String(i), time: height, inferred,
      lon: (dx * scale - height) / 10000, lat: -dy * scale / 10000,
    };
  });
  const get = i => ({
    id: { kind: "event", id: String(i) }, show: true, color: { alpha: 1 },
    outlineColor: { alpha: 1 }, pixelSize: 8, outlineWidth: 1, ...rows[i],
  });
  return centerEvent(50, 50, { get }, points, { ...viewport, matrix: m, time });
}

test("Time accepts the same front marker on a clear neighboring pixel when its stem masks the center", () => {
  assert.equal(timePick([{}]), "0");
  assert.equal(timePick([{ height: 1000 }, {}]), "1");
  assert.equal(timePick([{ height: 1000 }, {}], false), "1");
});

test("Time defers a blocked center when the neighboring pixel could select a different event", () => {
  const rows = [{}, { dx: 7, height: 40000 }];
  assert.equal(timePick(rows, false), "0");
  assert.equal(timePick(rows, true), undefined);
  // A line from another event can cross the center without its marker
  // covering either pixel. A marker alone to the left leaves the center clear.
  assert.equal(timePick([{ dx: -6 }]), "0");
  assert.equal(timePick([{ dx: -6 }, { dx: 10, height: 70000 }]), undefined);
});

test("Time masks a rim only when the stem follows the translucent pick pass", () => {
  const rows = [{ dx: -5.8, height: 30000 }, { height: 1000 }, { dx: 12, height: 80000 }];
  assert.equal(timePick(rows, false), "0");
  assert.equal(timePick(rows, true), undefined);
  assert.equal(timePick(rows, true, { stemsAfterRims: true }), "1");
  // Moving the line away still exposes the front rim at the center.
  assert.equal(timePick([rows[0], rows[1], { ...rows[2], dy: 6 }], true,
    { stemsAfterRims: true }), "0");
});

test("Time searches beyond the first ring of blocked pixels in the seven-pixel pick", () => {
  const lines = [-1, 0, 1].map(dy => ({ dx: 12, dy, height: 80000 }));
  assert.equal(timePick([{}, ...lines]), "0");
  // The stems converge toward the ground in this perspective view.
  const covered = Array.from({ length: 21 }, (_, i) => ({ dx: 14, dy: (i - 10) / 2, height: 80000 }));
  assert.equal(timePick([{}, ...covered], true, { stemsAfterRims: true }), undefined);
});

test("Time resolves separated markers but keeps close depths and silhouette edges on the GPU", () => {
  const far = { distance: 6000000 };
  assert.equal(timePick([{}, { height: 20100 }], false, far), "1");
  assert.equal(timePick([{}, { height: 20060 }], false, far), undefined);
  assert.equal(timePick([{ dx: 6.48 }], false), undefined);
  assert.equal(timePick([{ dx: 6.44 }], false), "0");
  // Inferred events have no stem in the rendered scene.
  assert.equal(timePick([{ dx: -6 }, { dx: 10, height: 70000, inferred: true }]), "0");
});

test("Time rejects depth ties, subpixel boundaries and unsupported positions", () => {
  assert.equal(timePick([{}, { height: 20001 }]), undefined);
  assert.equal(timePick([{ dx: 6.5 }]), undefined);
  assert.equal(timePick([{ height: -1 }]), undefined);
  assert.equal(timePick([{ height: 195000 }]), undefined);
  assert.equal(timePick([{ show: false }]), undefined);
  assert.equal(timePick([{ dx: 700 }]), undefined);
  assert.equal(timePick([{ dx: 0, height: NaN }]), undefined);
});

test("wide views still reject close globe depths and map coverage boundaries", () => {
  assert.equal(pick([at(6378137), at(6378037)], { ...globe, wide: true }), "0");
  assert.equal(pick([at(6378137), at(6378117)], { ...globe, wide: true }), undefined);
  assert.equal(pick([{ dx: 6.49 }], { wide: true }), undefined);
  assert.equal(pick([{ dx: 6.42 }], { wide: true }), "0");
});
