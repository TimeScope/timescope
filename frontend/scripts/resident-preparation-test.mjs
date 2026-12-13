import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript-js";
import { parseSource, transpile } from "./test-modules.mjs";

const ast = parseSource("resident-playback");
const klass = ast.statements.find((node) => ts.isClassDeclaration(node));
const method = name => klass.members
  .find((node) => node.name?.getText(ast) === name)
  .getText(ast);
const code = transpile(`class Preparation {
  ${method("prepare")}
  ${method("waitForFrame")}
}`);

function harness(readyAfter = Infinity, pages = 1, frameMs = 16) {
  const submitted = [];
  let now = 0,
    renders = 0;
  const primitives = [], drawn = [];
  const callbacks = new Set();
  const timers = new Set();
  const target = {
    scene: {
      isDestroyed: () => false,
      postRender: {
        addEventListener(callback) {
          callbacks.add(callback);
          return () => callbacks.delete(callback);
        },
      },
    },
    epoch: 0,
    span: 1,
    preparationMs: 0,
    primitives,
    uploads: Array.from({ length: pages }, (_, id) => () => {
      submitted.push(renders);
      primitives.push({ id, show: true, ready: false });
    }),
    setWindow() {},
  };
  const context = vm.createContext({
    performance: { now: () => now },
    setTimeout(resolve, milliseconds) {
      timers.add(resolve);
      queueMicrotask(() => {
        if (!timers.has(resolve)) return;
        now += milliseconds;
        resolve();
      });
      return resolve;
    },
    clearTimeout(timer) {
      timers.delete(timer);
    },
  });
  vm.runInContext(code, context);
  Object.setPrototypeOf(target, vm.runInContext("Preparation.prototype", context));
  const draw = () => {
    now += frameMs;
    for (const callback of callbacks) callback();
  };
  return {
    draw,
    stageWork(constructorMs = 4, chunkMs = 2) {
      target.preparationMs = constructorMs;
      target.pending = (function* () { now += chunkMs; yield; })();
    },
    run: (accept = () => true) =>
      target.prepare(accept, () => {
        const visible = primitives.filter(p => p.show);
        drawn.push(visible.map(p => p.id));
        if (++renders >= readyAfter) for (const p of visible) p.ready = true;
        if (Number.isFinite(readyAfter)) queueMicrotask(draw);
      }),
    pending: () => callbacks.size + timers.size,
    elapsed: () => now,
    renders: () => renders,
    submitted,
    primitives,
    drawn,
  };
}

test("the constructor shares the first slice and cancellation stops uploads at the first draw", async () => {
  const h = harness(1);
  h.stageWork();
  let accept = true;
  const pending = h.run(() => accept);
  assert.equal(h.renders(), 0);
  assert.deepEqual(h.submitted, []);
  assert.equal(h.pending(), 2);
  accept = false;
  h.draw();
  assert.equal(await pending, false);
  assert.equal(h.pending(), 0);
  assert.deepEqual(h.submitted, []);
  assert.equal(h.elapsed(), 2 + 16);
});

test("the first paint can interrupt a short first slice before uploads begin", async () => {
  const h = harness(1);
  h.stageWork(0.75, 0.5);
  const pending = h.run();
  assert.deepEqual(h.submitted, []);
  h.draw();
  assert.equal(await pending, true);
  assert.deepEqual(h.submitted, [0]);
  assert.equal(h.pending(), 0);
});

test("a missing initial draw yields for at most 40 ms before preparing the uploads", async () => {
  const h = harness(1);
  h.stageWork();
  assert.equal(await h.run(), true);
  assert.equal(h.elapsed(), 2 + 40 + 16);
  assert.equal(h.pending(), 0);
});

test("only pending pages draw during warmup and all return together on handoff", async () => {
  const h = harness(2, 6, 8);
  assert.equal(await h.run(), true);
  assert.deepEqual(h.drawn, [[0], [0], [1, 2], [3, 4, 5]]);
  assert(h.primitives.every(p => p.ready && p.show));
  assert.equal(h.pending(), 0);
});

test("cancellation during a later batch leaves parked pages hidden for disposal", async () => {
  const h = harness(1, 3);
  assert.equal(await h.run(() => h.renders() < 2), false);
  assert.deepEqual(h.drawn, [[0], [1, 2]]);
  assert.equal(h.primitives[0].show, false);
  assert.equal(h.pending(), 0);
});

test("uploads probe one page and grow bounded batches only on responsive frames", async () => {
  const fast = harness(1, 25);
  assert.equal(await fast.run(), true);
  assert.deepEqual(fast.submitted.slice(0, 6), [0, 1, 1, 2, 2, 2]);
  assert.equal(fast.submitted.length, 25);
  for (let frame = 0; frame < fast.renders(); frame++)
    assert(fast.submitted.filter(i => i === frame).length <= 6);
  const slow = harness(1, 7, 50);
  assert.equal(await slow.run(), true);
  assert.equal(slow.renders(), 7);
  assert.equal(slow.pending(), 0);
});

test("stalled GPU uploads fail early enough for standard playback before the native 15-second deadline", async () => {
  const h = harness();
  await assert.rejects(h.run(), /Prepared graphics timed out/);
  assert.equal(h.pending(), 0);
  assert(
    h.elapsed() < 15000,
    `optional GPU warm-up occupied ${h.elapsed()} ms`,
  );
});

test("responsive uploads still prepare normally and cancelled preparation stops requesting frames", async () => {
  const ready = harness(3);
  assert.equal(await ready.run(), true);
  assert.equal(ready.renders(), 3);
  assert.equal(ready.elapsed(), 48);
  assert.equal(ready.pending(), 0);
  const cancelled = harness();
  assert.equal(await cancelled.run(() => false), false);
  assert.equal(cancelled.renders(), 0);
});
