import { blockExternalRequests, expandRightPane, openWorkspacePage, useOfflineMaps } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, writeJsonReport, root, qaPaths } from "./qa-runtime.mjs";
// Real Rust jobs and UI; deterministic loopback model, no external requests.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createServer } from "node:http";
const out = qaPaths.out;
fs.mkdirSync(out, { recursive: true });
const { server, connect, token } = startLocalServer(
  fs.mkdtempSync(path.join(out, "profile-")),
  { demo: true, tokenFile: path.join(out, "token") },
);
const report = {
  passed: false,
  checks: [],
  errors: [],
  publicRequests: 0,
  modelCalls: 0,
};
let pending = 0,
  browser;
let holdReplies = false;
const heldReplies = new Set();
const model = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  const input = JSON.parse(body);
  assert(!input.tools);
  assert.equal(input.messages.length, 2);
  report.modelCalls++;
  pending++;
  if (holdReplies) await new Promise((resolve) => heldReplies.add(resolve));
  else await new Promise((r) => setTimeout(r, 750));
  const tags = input.messages[0].content.includes("topic labels");
  const content = tags
    ? { tags: ["coastal survey", "seabirds"] }
    : {
        text: "This finding summarizes the recorded values in the selected scope. It describes observations and does not establish a cause.",
      };
  const response = JSON.stringify({
    choices: [
      { message: { role: "assistant", content: JSON.stringify(content) } },
    ],
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(response);
  pending--;
});
const pass = (name) => {
  report.checks.push(name);
  console.log("PASS " + name);
};
try {
  const { url, api } = await connect();
  await api("open", {
    path: path.join(root, "samples/atlantic-hurricanes-2016-2025.chronoscope"),
  });
  await useOfflineMaps(api, { flatTerrain: true });
  await new Promise((r) => model.listen(0, "127.0.0.1", r));
  await api("si_configure", {
    url: `http://127.0.0.1:${model.address().port}/v1`,
    model: "focused-fixture",
  });
  const ids = (await api("query", { limit: 3, fields: ["id"] })).events.map(
    (e) => e.id,
  );
  for (const [i, id] of ids.entries())
    await api("edit", {
      id,
      changes: {
        note:
          i < 2
            ? "Survey recorded nesting seabirds beside a rocky coastline."
            : "",
        tags: i === 0 ? ["reviewed"] : [],
      },
    });
  await api("select", { ids, mode: "replace" });
  await api("view_set", { inspector_tab: "inspect" });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  page.setDefaultTimeout(30000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token, { count: 3568 });
  await expandRightPane(page);
  await page.waitForSelector("#suggest-tags");
  const openTags = async () => {
    await page.click("#suggest-tags");
    await page.waitForFunction(
      () => !document.querySelector("#focused-ai-provider")?.disabled,
    );
    await page.selectOption("#focused-ai-provider", "connected");
  };
  await openTags();
  holdReplies = true;
  await page.click("#focused-ai-generate");
  await page.waitForSelector("#focused-ai-generate[aria-busy=true]");
  assert(await page.locator(".focused-ai-spinner").isVisible());
  assert.equal(await page.textContent("#focused-ai-cancel"), "Cancel AI");
  await page.screenshot({ path: path.join(out, "tags-processing.png") });
  holdReplies = false;
  for (const release of heldReplies) release();
  heldReplies.clear();
  await page.waitForSelector("#focused-ai-apply:visible");
  assert.equal(await page.locator("tr[data-event-id]").count(), 3);
  assert.equal(
    (await api("events", { id: ids[0] })).events[0].tags.join(","),
    "reviewed",
  );
  pass(
    "Generic AI indicator and Cancel AI are visible while generating; suggestions do not edit records",
  );
  const rows = page.locator("tr[data-event-id]");
  await rows.nth(0).locator("input[type=text]").fill("shore birds, survey");
  await rows.nth(1).locator("input[type=checkbox]").uncheck();
  assert(await rows.nth(2).locator("input[type=checkbox]").isDisabled());
  await page.screenshot({ path: path.join(out, "tags-review.png") });
  await page.click("#focused-ai-apply");
  await page.waitForSelector(".focused-ai-dialog", { state: "detached" });
  assert.deepEqual((await api("events", { id: ids[0] })).events[0].tags, [
    "reviewed",
    "shore birds",
    "survey",
  ]);
  assert.deepEqual((await api("events", { id: ids[1] })).events[0].tags, []);
  await api("undo");
  assert.deepEqual((await api("events", { id: ids[0] })).events[0].tags, [
    "reviewed",
  ]);
  pass(
    "Review supports editable tags, per-record acceptance, blank skipping, additive apply and one Undo",
  );
  assert(await page.locator('[data-tab="patterns"]').isDisabled());
  assert.equal((await api("si_history")).messages.length, 0);
  await page.evaluate(() => window.__chronoscope.refresh());
  await openTags();
  await page.click("#focused-ai-generate");
  await page.waitForSelector("#focused-ai-apply:visible");
  await api("edit", {
    id: ids[0],
    changes: { note: "Changed after the preview" },
  });
  await page.click("#focused-ai-apply");
  await page.waitForFunction(() =>
    document
      .querySelector(".focused-ai-status")
      ?.textContent.includes("CONFLICT"),
  );
  assert.deepEqual((await api("events", { id: ids[0] })).events[0].tags, [
    "reviewed",
  ]);
  pass("Stale tag previews fail safely instead of applying to changed records");
  assert.deepEqual(report.errors, []);
  assert.equal(report.publicRequests, 0);
  report.passed = true;
} finally {
  for (const release of heldReplies) release();
  heldReplies.clear();
  writeJsonReport(path.join(out, "report.json"), report);
  await browser?.close();
  server.kill();
  await new Promise((r) => model.close(r));
}
