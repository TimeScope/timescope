import assert from "node:assert/strict";
import { loadModule } from "./test-modules.mjs";
const { timeElevationFraction } = await loadModule("time-axis");
const lo = Date.parse("2026-10-15T23:00:00Z") / 1000;
const hi = lo + 7200;

assert.equal(
  timeElevationFraction(lo, lo, hi),
  1,
  "Oldest event is at the top",
);
assert.equal(
  timeElevationFraction(hi, lo, hi),
  0,
  "Newest event is on the ground",
);
assert.equal(timeElevationFraction(lo - 60, lo, hi), 1);
assert.equal(timeElevationFraction(hi + 60, lo, hi), 0);
assert.equal(
  timeElevationFraction(lo, lo, lo),
  0,
  "Single-time data stays at ground level",
);
