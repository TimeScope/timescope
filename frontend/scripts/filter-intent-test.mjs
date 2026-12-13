import assert from "node:assert/strict";
import test from "node:test";
import { deferred, loadModule } from "./test-modules.mjs";
const { FilterIntent } = await loadModule("filter-intent");
// Hold real writes at known points. Both modes should coalesce inputs, but
// only continuous scrubbing should publish frames while more input is pending.
for (const progressive of [false, true]) {
  const mode = progressive ? "continuous scrub" : "range edit";
  test(`${mode} joins pending writes and publishes the right frames`, { timeout: 2000 }, async () => {
    let state = { filter: { start: 0, end: 100, search: "" }, revision: 1 };
    const writes = [], frames = [];
    const gates = Array.from({ length: progressive ? 2 : 1 }, () => ({
      entered: deferred(), resume: deferred(),
    }));
    const c = new FilterIntent(
      async () => structuredClone(state),
      async (filter, revision) => {
        const gate = gates[writes.length];
        writes.push(filter.start);
        if (gate) {
          gate.entered.resolve();
          await gate.resume.promise;
        }
        assert.equal(revision, state.revision);
        state = { filter, revision: revision + 1 };
      },
      async () => frames.push(state.filter.start),
    );
    const work = c.enqueue({ start: 20 }, 0, progressive);
    await gates[0].entered.promise;
    let finished = false;
    assert.equal(c.enqueue({ start: 40 }), work);
    c.enqueue({ start: 60 }).then(() => (finished = true));
    await Promise.resolve();
    assert.equal(finished, false);
    assert(c.protects("start"));
    assert.equal(c.desired({ start: 0 }).start, 60);
    gates[0].resume.resolve();
    if (progressive) {
      await gates[1].entered.promise;
      assert.deepEqual(frames, [20]);
      assert.equal(c.enqueue({ start: 80 }), work);
      gates[1].resume.resolve();
    }
    await c.idle();
    assert.deepEqual(writes, progressive ? [20, 60, 80] : [20, 60]);
    assert.deepEqual(frames, progressive ? [20, 60, 80] : [60]);
    assert.equal(state.filter.start, writes.at(-1));
    assert(finished);
  });
}

{
  let state = { filter: { start: 0, search: "" }, revision: 1 },
    conflict = true;
  const c = new FilterIntent(
    async () => structuredClone(state),
    async (filter, revision) => {
      if (conflict) {
        conflict = false;
        state = { filter: { start: 0, search: "external" }, revision: 2 };
        throw Error("CONFLICT: external mutation");
      }
      assert.equal(revision, 2);
      state = { filter, revision: 3 };
    },
    async () => {},
  );
  await c.enqueue({ start: 40 });
  assert.deepEqual(state.filter, { start: 40, search: "external" });
}
{
  let fail = true,
    state = { filter: { start: 0 }, revision: 1 };
  const c = new FilterIntent(
    async () => state,
    async (filter) => {
      if (fail) throw Error("fixture error");
      state = { filter, revision: 2 };
    },
    async () => {},
  );
  await assert.rejects(c.enqueue({ start: 40 }), /fixture error/);
  assert.equal(c.protects("start"), false);
  await assert.rejects(c.idle(), /fixture error/);
  fail = false;
  await c.flush();
  assert.equal(state.filter.start, 40);
  await c.enqueue({ start: 60 });
  assert.equal(state.filter.start, 60);
}
{
  let writes = 0;
  let refreshes = 0;
  const c = new FilterIntent(
    async () => ({ filter: { start: 0 }, revision: 1 }),
    async () => { writes++; },
    async () => {
      if (++refreshes === 1) throw Error("display refresh failed");
    },
  );
  await assert.rejects(c.enqueue({ start: 40 }), /display refresh failed/);
  await c.flush();
  assert.equal(writes, 1);
  assert.equal(refreshes, 2);
}
{
  let state = { filter: { start: 0, search: "" }, revision: 1 };
  const c = new FilterIntent(
    async () => state,
    async (filter) => {
      state = { filter, revision: 2 };
    },
    async () => {},
  );
  const a = c.enqueue({ start: 20 }, 10000),
    b = c.enqueue({ search: "captured input" }, 10000);
  assert.equal(a, b);
  assert.equal(c.protects("start"), true);
  await c.flush();
  assert.deepEqual(state.filter, { start: 20, search: "captured input" });
}
test("a delayed filter is dropped after a workspace switch", async () => {
  let workspace = "first";
  const writes = [];
  const intent = new FilterIntent(
    async () => ({ filter: { search: "" }, revision: 2, workspace }),
    async (...args) => writes.push(args),
    async () => {},
    () => workspace,
  );
  const stale = intent.enqueue({ search: "old" }, 220);
  workspace = "second";
  assert.deepEqual(intent.desired({ search: "" }), { search: "" });
  await intent.flush();
  await stale;
  assert.deepEqual(writes, []);
  await intent.enqueue({ search: "new" });
  assert.deepEqual(writes, [[{ search: "new" }, 2, "second"]]);
});

test("a queued pause reuses the write acknowledgement and rebases external edits", async () => {
  for (const external of [false, true]) {
    let reads = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    let state = { filter: { start: 1, search: "old" }, revision: 1, workspace: "w" };
    const revisions = [];
    const intent = new FilterIntent(
      async () => { ++reads; return state; },
      async (filter, revision) => {
        revisions.push(revision);
        if (state.revision !== revision) throw Error("CONFLICT: stale");
        state = { ...state, filter, revision: revision + 1 };
        return { revision: state.revision };
      },
      () => gate,
      () => "w",
    );
    const moving = intent.enqueue({ start: 2 }, 0, false, state);
    await Promise.resolve();
    if (external) state = { ...state, filter: { ...state.filter, search: "changed" }, revision: 3 };
    const pause = intent.enqueue({ start: 3 }, 0, false, state);
    release();
    await Promise.all([moving, pause]);
    assert.equal(reads, external ? 1 : 0);
    assert.deepEqual(revisions, external ? [1, 2, 3] : [1, 2]);
    assert.deepEqual(state.filter, { start: 3, search: external ? "changed" : "old" });
    await intent.enqueue({ start: 4 });
    assert.equal(reads, external ? 2 : 1, "a separate drain needs a fresh read");
  }
});

test("playback uses its last revision and retries conflicts against fresh filters", async () => {
  let reads = 0;
  let state = { filter: { start: 1, search: "A" }, revision: 1, workspace: "w" };
  const writes = [];
  const intent = new FilterIntent(
    async () => { reads++; return structuredClone(state); },
    async (filter, revision, workspace) => {
      assert.equal(workspace, "w");
      writes.push(revision);
      if (revision !== state.revision) throw Error("CONFLICT: intervening edit");
      state = { filter, revision: revision + 1, workspace };
    },
    async () => {},
    () => "w",
  );
  await intent.enqueue({ start: 2 }, 0, false, state);
  assert.equal(reads, 0);
  const earlier = state;
  state = { ...state, revision: 3, filter: { start: 2, search: "B" } };
  await intent.enqueue({ start: 4 }, 0, false, earlier);
  assert.deepEqual(writes, [1, 2, 3]);
  assert.equal(reads, 1);
  assert.deepEqual(state.filter, { start: 4, search: "B" });
});
