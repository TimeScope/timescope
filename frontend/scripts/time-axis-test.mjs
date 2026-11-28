import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const source = ts.transpileModule(
  fs.readFileSync(new URL("../src/time-axis.ts", import.meta.url), "utf8"),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  },
).outputText;
const { timeElevationFraction } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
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
