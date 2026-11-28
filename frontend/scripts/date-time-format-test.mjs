import ts from "typescript";
import fs from "node:fs";
import assert from "node:assert/strict";
const typesJs = ts.transpileModule(
  fs.readFileSync(new URL("../src/types.ts", import.meta.url), "utf8"),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  },
).outputText;
const typesUrl =
  "data:text/javascript;base64," + Buffer.from(typesJs).toString("base64");
const formats = await import(typesUrl);
const epoch = Date.parse("2026-10-15T13:04:05Z") / 1000;
for (const [date_format, expected] of [
  ["iso", "2026-10-15"],
  ["mdy", "10/15/2026"],
  ["mdy-short", "10/15/26"],
  ["dmy", "15/10/2026"],
  ["dmy-short", "15/10/26"],
  ["dmy-dots", "15.10.2026"],
]) {
  formats.setDateTimeDisplay({ date_format, time_format: "24h-seconds" });
  assert.equal(formats.displayDate(epoch), expected);
  assert.equal(formats.displayClock(epoch), "13:04:05");
  assert.equal(formats.time(epoch), "2026-10-15 13:04:05");
}
for (const time_format of [
  "12h",
  "12h-seconds",
  "24h",
  "24h-seconds",
  "system",
]) {
  formats.setDateTimeDisplay({ date_format: "iso", time_format });
  const display = formats.displayClock(epoch);
  assert(display.includes("04"));
  if (time_format.startsWith("24h")) assert(display.startsWith("13:04"));
  if (time_format.endsWith("seconds")) assert(display.includes(":05"));
  assert(formats.displayClock(-0.000001, true).includes(".999999"));
  assert.equal(formats.time(-0.000001), "1969-12-31 23:59:59.999999");
  assert.equal(formats.time(Date.parse("-003000-01-01T12:34:56.125Z") / 1000), "-003000-01-01 12:34:56.125");
  assert.equal(formats.time(Date.parse("+012345-01-01T12:34:56.125Z") / 1000), "+012345-01-01 12:34:56.125");
}
assert.equal(formats.displayTime(NaN), "Invalid time");
console.log(
  "PASS UTC date and clock formats, canonical time and invalid input",
);
