import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript-js";
import { parseSource, transpile } from "./test-modules.mjs";

const ast = parseSource("resident-playback");
const klass = ast.statements.find((node) => ts.isClassDeclaration(node));
const method = klass.members
  .find((node) => node.name?.getText(ast) === "prepare")
  .getText(ast);
const code = transpile(`const prepare = ({ ${method} }).prepare;`);

function harness(readyAfter = Infinity, pages = 1, frameMs = 16) {
  const submitted = [];
  let now = 0,
    renders = 0;
  const primitive = { ready: false };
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
    primitives: [primitive],
    uploads: Array.from({length: pages}, () => () => submitted.push(renders)),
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
  const prepare = vm.runInContext("prepare", context);
  return {
    run: (accept = () => true) =>
      prepare.call(target, accept, () => {
        if (++renders >= readyAfter) primitive.ready = true;
        if (Number.isFinite(readyAfter)) {
          queueMicrotask(() => {
            now += frameMs;
            for (const callback of callbacks) callback();
          });
        }
      }),
    pending: () => callbacks.size + timers.size,
    elapsed: () => now,
    renders: () => renders,
    submitted,
  };
}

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
