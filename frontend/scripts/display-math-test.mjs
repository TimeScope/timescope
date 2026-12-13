import assert from "node:assert/strict";
import { loadModule } from "./test-modules.mjs";
const { triangularBlur, heatColor, orderedTrails, trailEdges } = await loadModule("display-math");
// Independent direct 2-D convolution, including rectangular bandwidth and edges.
for (const [w, h, rx, ry] of [
  [9, 7, 2, 3],
  [1, 8, 6, 2],
  [13, 1, 3, 5],
  [6, 9, 1, 1],
]) {
  const input = Float64Array.from(
      { length: w * h },
      (_, i) => ((i * 17) % 13) / 3,
    ),
    out = triangularBlur(input, w, h, rx, ry);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let expected = 0;
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++)
          expected +=
            input[j * w + i] *
            Math.max(0, 1 - Math.abs(i - x) / (rx + 1)) *
            Math.max(0, 1 - Math.abs(j - y) / (ry + 1));
      assert.ok(
        Math.abs(out[y * w + x] - expected) < 1e-9,
        `${w}x${h} ${x},${y}: ${out[y * w + x]} vs ${expected}`,
      );
    }
}
assert.equal(heatColor(0, 1)[3], 0);
assert.ok(heatColor(2, 1)[3] > 0);
const points = Array.from({ length: 10000 }, (_, i) => ({
  id: String(i),
  entity: 0,
  time: i * 60,
  lon: i / 100000,
}));
// Include interleaved tracks, unsorted epochs, same-time string IDs, a
// sparse entity dictionary, and both sides of the linear grouping cutoff.
for (const n of [0, 1023, 1024, 20000]) {
  const rows = Array.from({ length: n }, (_, i) => ({
    id: String(10000000000000000000n + BigInt(i)), entity: i % 83, time: i, lon: 0,
  }));
  for (const mode of ["time", "ties", "shuffled", "sparse"]) {
    if (mode === "ties") rows.reverse().forEach(p => p.time = 3);
    if (mode === "shuffled") rows.forEach((p, i) => p.time = (i * 13679) % 121);
    if (mode === "sparse" && n) rows[0].entity = 99999;
    const copy = rows.slice();
    const ordered = orderedTrails(rows);
    const expected = copy.slice().sort((a, b) => a.entity - b.entity || a.time - b.time || a.id.localeCompare(b.id));
    assert(ordered.every((p, i) => p === expected[i]));
    assert.equal(ordered.length, expected.length);
    assert(rows.every((p, i) => p === copy[i]));
  }
}
const projection = (i) => [i, 0, 0];
assert.deepEqual(trailEdges(points, projection, new Set(), 2, 180), [
  [0, 9999],
]);
assert.deepEqual(trailEdges(points, projection, new Set(["500"]), 2, 180), [
  [0, 500],
  [500, 9999],
]);
points[200].inferred = true;
assert.deepEqual(trailEdges(points, projection, new Set(), 2, 180), [
  [0, 200],
  [200, 9999],
]);
assert.equal(trailEdges(points, projection, new Set(), 0, 180).length, 9999);
const gaps = [
  { id: "1", entity: 0, time: 0, lon: 179 },
  { id: "2", entity: 0, time: 60, lon: -179 },
  { id: "3", entity: 0, time: 86400, lon: -178 },
  { id: "4", entity: 1, time: 86460, lon: -177 },
];
assert.deepEqual(trailEdges(gaps, projection, new Set(), 2, 180), []);
console.log(
  "Display math: independent kernel oracle, bounds, protected evidence, full trails and discontinuities passed.",
);
