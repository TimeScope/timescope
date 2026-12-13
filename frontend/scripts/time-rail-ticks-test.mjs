import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./test-modules.mjs";
const { railTicks } = await loadModule("time-rail-ticks");
const { TimeHistogram } = await loadModule("time-histogram");
const epoch = (s) => Date.parse(s + "Z") / 1000;
function scale(a, b, h = 800) {
  return railTicks(epoch(a), epoch(b), h);
}

test("histogram reuses bins, updates changed counts and dims only crossed edges", () => {
  let children, replacements = 0, toggles = 0;
  const root = {
    ownerDocument: {
      createElement() {
        const classes = new Set();
        return {
          style: {}, dataset: {}, classes,
          setAttribute(key, value) { this[key] = value; },
          classList: {
            toggle(name, active) {
              toggles++;
              if (active) classes.add(name);
              else classes.delete(name);
            },
          },
        };
      },
    },
    append(cursor) { children = [cursor]; },
    replaceChildren(...nodes) { children = nodes; replacements++; },
  };
  const histogram = new TimeHistogram(root);
  const counts = Array(100).fill(0), selected = Array(100).fill(0);
  counts[2] = 5;
  counts[25] = 10;
  selected[25] = 1;
  histogram.setData(counts, selected);
  histogram.setWindow(0.25, 0.5, 0.4);
  assert.equal(children.length, 101);
  assert.equal(children[2].style.width, "50%");
  assert.equal(children[3].style.width, "2%");
  assert(children[25].classes.has("selected"));
  assert(!children[25].classes.has("dim"));
  assert(!children[50].classes.has("dim"));
  assert(children[51].classes.has("dim"));
  toggles = 0;
  histogram.setWindow(0.251, 0.501, 0.45);
  histogram.setWindow(0.252, 0.502, 0.46);
  assert.equal(toggles, 1);
  assert(children[25].classes.has("dim"));
  assert.equal(children.at(-1).style.top, "46%");
  counts[25] = 20;
  selected[25] = 0;
  histogram.setData(counts, selected);
  assert.equal(replacements, 1);
  assert.equal(children[2].style.width, "25%");
  assert.equal(children[25].dataset.tooltip, "20 events");
  assert.equal(children[25]["aria-description"], "20 events");
  assert(!children[25].classes.has("selected"));
  assert(children[25].classes.has("dim"));
  histogram.setWindow(0, 1, 0);
  assert(children.slice(0, -1).every(bar => !bar.classes.has("dim")));
  histogram.setData([], []);
  assert.equal(children.length, 1);
  assert.equal(children[0].className, "cursor");
});

test("month gutter names months once and aligns half-month marks to calendar dates", () => {
  const s = scale("2018-08-01", "2018-10-01", 400);
  assert.equal(s.heading, "2018");
  assert.deepEqual(
    s.ticks.filter(t => [1, 16].includes(new Date(t.time * 1000).getUTCDate())).map((t) => [t.group, t.label]),
    [
      ["AUG", "01"],
      ["", "16"],
      ["SEP", "01"],
      ["", "16"],
      ["OCT", "01"],
    ],
  );
  const september = s.ticks.find(t => t.group === "SEP");
  assert.equal(september.time, epoch("2018-09-01"));
  assert.notEqual(september.fraction, 0.5); // August has 31 days.
});
test("spare space between days gets UTC hours while preserving midnight dates", () => {
  const s = scale("2024-08-01", "2024-08-05", 400);
  assert(s.ticks.some(t => t.level === "hour" && t.label === "12:00"));
  for (const day of [1, 2, 3, 4, 5]) {
    assert(s.ticks.some(t => t.time === epoch(`2024-08-0${day}`) && t.label === `0${day}`));
  }
  assert.equal(s.ticks.filter(t => t.group === "AUG").length, 1);
  s.ticks.forEach((t, i) => {
    if (i) assert((t.fraction - s.ticks[i - 1].fraction) * 400 >= 39.999);
  });
  const compact = scale("2024-08-01", "2024-08-05", 180);
  assert(!compact.ticks.some(t => t.level === "hour"));
});
test("calendar gaps gain days without displacing month boundaries", () => {
  const s = scale("2018-08-01", "2018-10-01", 400);
  assert(s.ticks.length > 5);
  assert(s.ticks.some(t => t.group === "SEP" && t.label === "01"));
});
test("partial-day endpoints keep their date on a mixed day/hour ruler", () => {
  const s = scale("2024-08-01T05:30:00", "2024-08-05T17:45:00", 400);
  assert.equal(s.ticks[0].label, "01");
  assert.equal(s.ticks.at(-1).label, "05");
});
test("partial months, leap day and year transitions retain unambiguous UTC context", () => {
  const s = scale("2024-02-20", "2024-03-10");
  assert(
    s.ticks.some((t) => t.group === "MAR" && t.time === epoch("2024-03-01")),
  );
  assert.equal(s.ticks[0].label, "20");
  assert.equal(s.ticks.at(-1).label, "10");
  const years = scale("2023-12-15", "2024-02-15");
  assert.equal(years.heading, "2023–2024");
  assert(years.ticks.some((t) => t.group === "JAN 24"));
});
test("intraday and subsecond rulers have distinct bounded labels", () => {
  const hours = scale("2024-08-01T10:00:00", "2024-08-01T16:00:00");
  assert.equal(hours.date, "AUG 01");
  assert(hours.ticks.every((t) => /^\d\d:\d\d$/.test(t.label)));
  const a = epoch("2024-08-01T10:00:00");
  const tiny = railTicks(a + 0.12, a + 0.121, 700);
  assert(
    new Set(tiny.ticks.map((t) => t.label + t.detail)).size ===
      tiny.ticks.length,
  );
  assert(tiny.ticks.every((t) => t.detail.startsWith(".")));
});
test("long studies use annual landmarks and add calendar months as the rail grows", () => {
  const lo = epoch("2016-08-16"),
    hi = epoch("2025-11-01");
  const compact = railTicks(lo, hi, 650);
  assert(compact.ticks.filter((t) => t.level === "year").length >= 7);
  assert(compact.ticks.some((t) => t.label === "2020"));
  const tall = railTicks(lo, hi, 1100);
  assert(tall.ticks.length > compact.ticks.length);
  assert(tall.ticks.some((t) => t.level === "month" && t.label === "JUL"));
  for (const t of tall.ticks.filter((t) => t.level === "year")) {
    assert.equal(t.time, epoch(`${t.label}-01-01`));
  }
  const fiveYears = scale("2021-08-16", "2025-11-01", 650);
  assert(fiveYears.ticks.some((t) => t.level === "year" && t.label === "2023"));
  assert(fiveYears.ticks.some((t) => t.level === "month" && t.label === "JUL"));
});
test("available height increases date detail instead of imposing an eight-label cap", () => {
  const small = scale("2018-08-01", "2018-10-01", 400);
  const large = scale("2018-08-01", "2018-10-01", 1000);
  assert(large.ticks.length > 8);
  assert(large.ticks.length > small.ticks.length);
  assert.equal(large.heading, small.heading);
});
test("label placement stays bounded and separated over very short, long and resized studies", () => {
  for (const [lo, hi] of [
    [0, 0],
    [0, 1],
    [epoch("1900-01-01"), epoch("2100-01-01")],
    [epoch("2023-01-01"), epoch("2025-12-31")],
  ]) {
    for (const height of [40, 100, 300, 800, 2000]) {
      const s = railTicks(lo, hi, height);
      assert(
        s.ticks.length > 0 &&
          s.ticks.length <= Math.min(132, Math.floor(height / 40) + 1),
      );
      s.ticks.forEach((t, i) => {
        assert(t.fraction >= 0 && t.fraction <= 1);
        if (i)
          assert((t.fraction - s.ticks[i - 1].fraction) * height >= 39.999);
      });
    }
  }
  for (const args of [
    [NaN, 0, 100],
    [1, 0, 100],
    [0, Infinity, 100],
    [0, 1, 0],
  ])
    assert.deepEqual(railTicks(...args).ticks, []);
});
