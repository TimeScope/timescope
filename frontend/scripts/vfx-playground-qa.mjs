import assert from "node:assert/strict";
import { withLocalApp } from "./local-browser.mjs";

await withLocalApp("vfx-playground", async ({ page, api, pass }) => {
  const before = await api("snapshot", { compact: true });
  assert.ok(before.workspace_id && before.count > 0);
  const address = new URL(page.url());
  address.searchParams.set("vfx-preview", "1");
  await page.goto(address.href);
  await page.waitForFunction(() => Boolean(window.__chronoscope?.ready));
  await page.evaluate(() => window.__chronoscope.ready);

  const { workspace_id, count } = await page.evaluate(() => window.__chronoscope.snapshot);
  assert.equal(workspace_id, before.workspace_id);
  assert.equal(count, before.count);
  assert.equal(await page.locator("#vfx-playground").count(), 0);
  const play = page.locator("#play");
  await play.click();
  await page.waitForFunction(() => window.__chronoscope.view.playback);
  await play.click();
  await page.waitForFunction(() => !window.__chronoscope.view.playback);
  const errors = await page.evaluate(() => window.__chronoscope.view.diagnostics().renderErrorCount);
  assert.equal(errors, 0);
  pass("The former preview URL opens the current workspace and its Play button starts and stops playback");
}, { demo: true });
