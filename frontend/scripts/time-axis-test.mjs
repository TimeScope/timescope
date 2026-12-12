import assert from "node:assert/strict";
import { loadModule } from "./test-modules.mjs";
const { timeElevationFraction } = await loadModule("time-axis");
const lo = Date.parse("2026-10-15T23:00:00Z") / 1000;
const hi = lo + 7200;

for (const [time, expected] of [[lo - 60, 1], [lo, 1], [lo + 3600, 0.5], [hi, 0], [hi + 60, 0]]) {
  assert.equal(timeElevationFraction(time, lo, hi), expected, `Oldest at top, newest at ground: ${time}`);
}
assert.equal(timeElevationFraction(lo, lo, lo), 0, "Single-time data stays at ground level");

const { globeElevationScale: scale, globeElevationSlider: slider } =
  await loadModule("time-elevation");
assert.equal(scale(0), 0);
assert.equal(scale(1), 0.05);
assert.equal(scale(50), 1);
assert.equal(scale(100), 20);
assert.equal(slider(false, 20), 0);
assert.equal(slider(true, 1), 50);
for (let i = 1; i <= 100; i++) {
  assert.equal(slider(true, scale(i)), i);
  if (i > 1) assert(scale(i) > scale(i - 1));
}
console.log(
  "PASS globe elevation Off, 0.05x/1x/20x anchors, monotonic height and all 100 slider roundtrips",
);
