import assert from "node:assert/strict";
import { bundleModule, loadModule } from "./test-modules.mjs";
// Bundle the real module's imports too: a data URL has no filesystem base for
// the tooltip dependency introduced by the playback controls.
const { PlaybackClock, playbackSpeeds, playbackIncrements } = await bundleModule("playback-speed", {
  target: "es2022",
});
for (const increment of playbackIncrements) {
  for (const rate of playbackSpeeds) {
    const clock = new PlaybackClock(rate, 0, increment);
    assert.equal(clock.seconds(1000), rate * increment);
  }
}
// Both live settings integrate the old rate up to the exact change instant.
const clock = new PlaybackClock(1, 0, 3600);
assert.equal(clock.seconds(500), 1800);
clock.setSpeed(0.25, 1000);
assert.equal(clock.seconds(2000), 4500);
clock.setIncrement(86400, 2500);
assert.equal(clock.seconds(3000), 15750);
clock.setSpeed(2, 3000);
clock.setIncrement(604800, 3000);
assert.equal(clock.seconds(4000), 1225350);
assert.equal(clock.seconds(3999), 1225350); // An older frame cannot reverse time.
assert.equal(clock.seconds(4000), 1225350);
console.log("PASS 24 speed/increment combinations and live rate continuity");

const { PlaybackWindow, fadeAmount, departureDuration, recentHistorySpan } = await loadModule("playback-window");
const fade = new PlaybackWindow(0.1, true);
assert.deepEqual(fade.advance(0.2, 0.4, true), [0.2, 0.4]);
assert.deepEqual(fade.advance(0.3, 0.5, false), [0.3, 0.5]);
assert.deepEqual(fade.advance(0.4, 0.6, false), [0.3, 0.6]);
assert.deepEqual(fade.advance(0.1, 0.3, false), [0.1, 0.3]); // new loop clears accumulated history
assert.deepEqual(fade.advance(0.2, 0.4, true), [0.2, 0.4]);
assert.deepEqual(fade.advance(0.3, 0.5, false), [0.3, 0.5]);
const keep = new PlaybackWindow(0.1, false);
assert.deepEqual(keep.advance(0.2, 0.4, false), [0.1, 0.4]);
assert.deepEqual(keep.advance(0.4, 0.6, false), [0.1, 0.6]);
const full = new PlaybackWindow(0, false);
assert.deepEqual(full.advance(0, 1, false), [0, 1]);
console.log(
  "PASS moving and cumulative playback windows, live toggles, wrap reset and full-range playback",
);

assert.equal(fadeAmount(false), 0);
assert.equal(fadeAmount(true), 50);
assert.equal(departureDuration(50), 800);
assert.equal(departureDuration(100), 120);
assert(departureDuration(1) > 4000);
const observations = [10, 10, 8, 3, 9, 9, 5].map((time) => ({ time }));
assert.equal(recentHistorySpan(observations), 2);
assert.equal(recentHistorySpan([{ time: 10 }, { time: 10 }, { time: 8 }]), 4);
assert.equal(recentHistorySpan([]), 0);
assert.equal(recentHistorySpan([{ time: 10 }], [{ time: 8 }, { time: 9 }]), 2);
assert.equal(recentHistorySpan([{ time: NaN }, { time: 5 }]), 0);
let previousWidth = Infinity,
  previousDuration = Infinity;
for (let amount = 1; amount <= 100; amount++) {
  const history = new PlaybackWindow(0.2, amount);
  const [start, end] = history.advance(0.2, 0.6, amount, 0.02, 0.4);
  assert(end - start <= previousWidth + 1e-12);
  assert(departureDuration(amount) <= previousDuration);
  previousWidth = end - start;
  previousDuration = departureDuration(amount);
}
const short = new PlaybackWindow(0.2, 100);
const [recentStart, recentEnd] = short.advance(0.2, 0.6, 100, 0.02, 0.4);
assert(Math.abs(recentStart - 0.58) < 1e-12 && recentEnd === 0.6);
const concurrent = Array.from({ length: 61 }, (_, i) => i / 100).flatMap(
  (time) => [
    { entity: "A", time },
    { entity: "B", time },
  ],
);
const retained = concurrent.filter(
  (p) => p.time >= recentStart && p.time <= recentEnd,
);
assert(retained.length <= 6 && retained.length >= 4);
assert.equal(new Set(retained.map((p) => p.entity)).size, 2);
const long = new PlaybackWindow(0.4, 10);
const expanded = long.advance(0.4, 0.6, 10, 0.02, 0.2);
assert(expanded[0] === 0.4 && expanded[1] === 0.6);
const lingered = long.advance(0.8, 1, 10, 0.02, 0.2);
assert(lingered[0] === 0.4 && lingered[1] === 1);
assert.equal(long.advance(0.81, 1.01, 0, 0.02, 0.2)[0], 0.4);
const sweep = new PlaybackWindow(0, 100);
const narrowed = sweep.advance(0, 0.45, 100, 0.02, 1);
assert(Math.abs(narrowed[0] - 0.43) < 1e-12 && narrowed[1] === 0.45);
console.log(
  "PASS fade strength shortens history/lifetime monotonically, preserves concurrent entities and supports full-range sweeps and live Off",
);
