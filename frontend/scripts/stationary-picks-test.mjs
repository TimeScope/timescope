import assert from "node:assert/strict";
import test from "node:test";
import { deferred, loadModule } from "./test-modules.mjs";
const { StationaryPicks } = await loadModule("stationary-picks");
const turn = () => new Promise(resolve => setImmediate(resolve));

function setup({ fullView, bounded, centerHit } = {}) {
  const calls = [];
  const listeners = new Set();
  let current = true, moving = false;
  const abort = new AbortController();
  const scene = {
    requestRenderMode: true, drawingBufferWidth: fullView ? 800 : 3800, drawingBufferHeight: fullView ? 600 : 2100,
    canvas: new EventTarget(),
    preRender: { addEventListener(f) { listeners.add(f); return () => listeners.delete(f); } },
    async capturePickIds(p, size) {
      if (!p) {
        calls.push(["full"]);
        return fullView.promise;
      }
      calls.push(["read", p.x, size]);
      if (bounded) return bounded.promise;
      return { isCurrent: () => current, pick: (_, width) => ({ id: width }) };
    },
    async pick(p, size) { calls.push(["direct", p.x, size]); return { id: "direct" }; },
  };
  const picks = new StationaryPicks(scene, abort.signal, () => moving, centerHit);
  return {
    picks, calls, abort, listeners, canvas: scene.canvas, render: () => listeners.forEach(f => f()),
    invalidate: () => current = false, move: () => moving = true,
  };
}
const point = { x: 7, y: 19 };
test("only a confirmed stationary center hit can bypass an uncached GPU read", async () => {
  const centerHit = p => p.x === 7 ? { id: "circle" } : undefined;
  const { picks, calls, render, move, abort } = setup({ centerHit });
  assert.equal((await picks.pick(point, 7, false)).hit.id, "circle");
  assert.deepEqual(calls, []);
  render();
  assert.equal((await picks.pick({ ...point, x: 8 }, 7, false)).hit.id, "direct");
  assert.equal((await picks.pick(point, 7, true)).exact.id, 1);
  const press = picks.press(point, 7);
  assert.equal((await picks.pick(point, 7, false, press)).hit.id, 7);
  move();
  assert.equal((await picks.pick(point, 7, false)).hit.id, "direct");
  abort.abort();
  assert.deepEqual(await picks.pick(point, 7, false), {});
  assert.deepEqual(calls, [["direct", 8, 7], ["read", 7, 7], ["read", 7, 7], ["direct", 7, 7]]);
});

test("a mouse press reads a bounded region once for the event and hex center", async () => {
  const { picks, calls } = setup();
  const ticket = picks.press(point, 7);
  assert.deepEqual(calls, [["read", 7, 7]]);
  const { hit, exact } = await picks.pick(point, 7, true, ticket);
  assert.equal(hit.id, 7);
  assert.equal(exact.id, 1);
  assert.equal(calls.length, 1);
});
test("expired or displaced press tickets cannot select a stale event", async () => {
  for (const stale of [true, false]) {
    const { picks, calls, invalidate } = setup();
    const ticket = picks.press(point, 7);
    if (stale) invalidate();
    const result = await picks.pick(stale ? point : { ...point, x: 9 }, 7, false, ticket);
    assert.equal(result.hit.id, "direct");
    assert.deepEqual(calls.at(-1), ["direct", stale ? 7 : 9, 7]);
  }
});
test("camera movement suppresses speculation and disposal cancels the press", async () => {
  const { picks, calls, move, abort } = setup();
  const press = picks.press(point, 7);
  move();
  assert.equal(picks.press(point, 7), undefined);
  abort.abort();
  assert.equal((await picks.pick(point, 7, false, press)).hit, undefined);
  assert.equal(calls.length, 1);
});
test("a new render releases a click before its obsolete press readback finishes", async () => {
  const bounded = deferred();
  const { picks, calls, render } = setup({ bounded });
  const click = picks.pick(point, 7, false, picks.press(point, 7));
  render();
  await turn();
  assert.deepEqual(calls, [["read", 7, 7], ["direct", 7, 7]]);
  bounded.resolve({ isCurrent: () => true, pick: () => ({ id: "obsolete" }) });
  assert.equal((await click).hit.id, "direct");
});
test("obsolete full captures don't block fresh presses or overlap another full read", async () => {
  const fullView = deferred();
  const { picks, calls, render } = setup({ fullView });
  await picks.pick(point, 7, false);
  const repeat = picks.pick(point, 7, false);
  assert.deepEqual(calls.at(-1), ["full"]);
  render();
  const press = picks.press(point, 7);
  assert.ok(press);
  assert.equal((await picks.pick(point, 7, false, press)).hit.id, 7);
  const third = picks.pick(point, 7, false);
  await turn();
  assert.deepEqual(calls, [
    ["direct", 7, 7], ["full"], ["read", 7, 7], ["direct", 7, 7], ["direct", 7, 7],
  ]);
  fullView.resolve({ isCurrent: () => true, pick: () => ({ id: "obsolete" }) });
  assert.equal((await repeat).hit.id, "direct");
  assert.equal((await third).hit.id, "direct");
  await turn();
  assert.ok(picks.press(point, 7));
});
test("same-frame picks share a pending capture and reuse exact ID pixels", async () => {
  const fullView = deferred();
  const { picks, calls } = setup({ fullView });
  await picks.pick(point, 7, false);
  const first = picks.pick(point, 7, true);
  const second = picks.pick({ ...point, x: 13 }, 7, true);
  fullView.resolve({ isCurrent: () => true, pick: (p, width) => ({ id: [p.x, width] }) });
  assert.deepEqual((await first).exact.id, [7, 1]);
  assert.deepEqual((await second).hit.id, [13, 7]);
  assert.deepEqual((await picks.pick(point, 7, false)).hit.id, [7, 7]);
  assert.deepEqual(calls, [["direct", 7, 7], ["full"]]);
});
test("hover capture requires a stationary pointer and a stationary frame", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fullView = deferred();
  const { picks, calls, canvas, render } = setup({ fullView });
  const hover = () => canvas.dispatchEvent(new Event("pointermove"));
  hover();
  canvas.dispatchEvent(new Event("pointerleave"));
  t.mock.timers.tick(150);
  hover();
  render();
  t.mock.timers.tick(150);
  hover();
  t.mock.timers.tick(149);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [["full"]]);
  const click = picks.pick(point, 7, false);
  fullView.reject(new Error("Read failed"));
  assert.equal((await click).hit.id, "direct");
  assert.deepEqual(calls.at(-1), ["direct", 7, 7]);
});
test("disposal releases pending reads and unsubscribes even if mapping later fails", async () => {
  const bounded = deferred();
  const { picks, calls, abort, listeners } = setup({ bounded });
  const click = picks.pick(point, 7, true, picks.press(point, 7));
  abort.abort();
  assert.equal(listeners.size, 0);
  assert.deepEqual(await click, {});
  bounded.reject(new Error("Disposed"));
  assert.deepEqual(calls, [["read", 7, 7]]);
});
