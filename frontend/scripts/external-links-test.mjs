import test from "node:test";
import assert from "node:assert/strict";
import { loadModule } from "./test-modules.mjs";

const { externalLinkClick } = await loadModule("external-links");
test("native map credit clicks open once and ordinary navigation stays local", (t) => {
  const original = globalThis.HTMLAnchorElement;
  globalThis.HTMLAnchorElement = class {};
  t.after(() => {
    if (original === undefined) delete globalThis.HTMLAnchorElement;
    else globalThis.HTMLAnchorElement = original;
  });
  const href = "https://example.test/maps?a=b&c=d#source";
  const link = Object.assign(new HTMLAnchorElement(), { href, target: "_blank" });
  const click = (options = {}) => {
    let prevented = false;
    const url = externalLinkClick({
      button: 0,
      composedPath: () => [{}, link],
      preventDefault: () => { prevented = true; },
      ...options,
    });
    assert.equal(prevented, url !== undefined);
    return url;
  };
  assert.equal(click(), href);
  assert.equal(click({ defaultPrevented: true }), undefined);
  assert.equal(click({ button: 1 }), undefined);
  assert.equal(click({ altKey: true }), undefined);
  assert.equal(click({ composedPath: () => [{}] }), undefined);
  link.target = "";
  assert.equal(click(), undefined);
  assert.equal(click({ ctrlKey: true }), href);
  assert.equal(click({ shiftKey: true }), href);
});
