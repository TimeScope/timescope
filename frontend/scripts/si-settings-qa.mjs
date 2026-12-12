import { blockExternalRequests, expandRightPane, useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, writeJsonReport, qaPaths } from "./qa-runtime.mjs";
// One scrollable SI settings surface, real Rust MCP connections and explicit grants.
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
  toolExecutions: 0,
  unexpectedServiceConfigurations: 0,
  publicRequests: 0,
};
let browser;
const save = () =>
  writeJsonReport(path.join(out, "report.json"), report);
const pass = (name) => {
  report.checks.push(name);
  save();
  console.log("PASS " + name);
};
const tools = Array.from({ length: 8 }, (_, i) => ({
  name: i === 0 ? "lookup_records" : "tool_" + i,
  description: "Fixture permissions review. ".repeat(12),
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: i === 0 },
}));
const remote = createServer(async (req, res) => {
  if (req.method === "DELETE") {
    res.writeHead(202);
    res.end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  assert(!body.includes("draft-secret"));
  if (req.url === "/denied") {
    res.writeHead(403);
    res.end();
    return;
  }
  const m = JSON.parse(body);
  let result;
  if (m.method === "server/discover")
    result = {
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      ttlMs: 0,
      cacheScope: "private",
    };
  else if (m.method === "initialize")
    result = {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "Settings fixture", version: "1" },
    };
  else if (m.method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  } else if (m.method === "tools/list")
    result = { resultType: "complete", tools, ttlMs: 0, cacheScope: "private" };
  else if (m.method === "tools/call") {
    report.toolExecutions++;
    result = { content: [], isError: false };
  } else throw Error("Unexpected fixture method " + m.method);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
});
try {
  const { url, api } = await connect();
  await useOfflineMaps(api, { flatTerrain: true });
  await new Promise((resolve) => remote.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  page.on("request", (r) => {
    if (
      r.url().endsWith("/api/invoke") &&
      r.postDataJSON()?.command === "si_configure"
    )
      report.unexpectedServiceConfigurations++;
  });
  await blockExternalRequests(context, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token, { count: 192 });
  await checkChatLabels(page, api);
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.click("#si-settings");
  await page.waitForSelector("#client-list");
  assert.equal(await page.locator(".modal").count(), 1);
  assert.equal(
    await page.locator(".si-settings-tabs,[data-si-section]").count(),
    0,
  );
  assert.equal(await page.locator("#client-kind").count(), 1);
  assert.equal(await page.locator("#si-provider,#si-local-info").count(), 0);
  assert.equal(
    await page
      .locator(".si-settings-content")
      .getByText(/Apple Intelligence/)
      .count(),
    0,
  );
  assert.equal(
    (await api("capabilities")).assistant.providers.join(","),
    "openai-compatible",
  );
  pass(
    "SI settings offers connected model services without an Apple Intelligence provider",
  );
  const bounds = await page.locator(".preferences-dialog").boundingBox(),
    close = await page
      .locator(".preferences-dialog > .modal-head [data-close]")
      .boundingBox();
  async function stable() {
    assert.deepEqual(
      await page.locator(".preferences-dialog").boundingBox(),
      bounds,
    );
    assert.deepEqual(
      await page
        .locator(".preferences-dialog > .modal-head [data-close]")
        .boundingBox(),
      close,
    );
  }
  await page.fill("#si-url", "http://127.0.0.1:7777/v1");
  await page.fill("#si-model", "unsaved-model-draft");
  await page.fill("#si-key", "draft-secret");
  await page.selectOption("#client-kind", "stdio");
  await stable();
  await page.selectOption("#client-kind", "http");
  await stable();
  const scroll = await page
    .locator(".preferences-panels")
    .evaluate((e) => ({ scroll: e.scrollHeight, height: e.clientHeight }));
  assert(scroll.scroll > scroll.height);
  pass(
    "Service and Tools share one fixed-size scrolling window; transport changes keep close controls stationary",
  );
  await page.fill("#client-name", "Settings fixture");
  await page.fill(
    "#client-url",
    `http://127.0.0.1:${remote.address().port}/mcp`,
  );
  await page.click("#client-connect");
  await page.waitForSelector("[data-client-tool]");
  await stable();
  assert.equal(await page.locator("[data-client-tool]").count(), 8);
  assert.equal(await page.inputValue("#si-model"), "unsaved-model-draft");
  assert.equal(await page.inputValue("#si-key"), "draft-secret");
  assert.equal(await page.locator("#client-kind").count(), 1);
  const id = (await api("client_status")).connections[0].id;
  assert.equal((await api("client_status")).connections[0].granted, 0);
  await page
    .locator("[data-client-tool]")
    .first()
    .locator("select")
    .selectOption("read");
  await page.click("#client-grants-save");
  await page.waitForFunction(
    () =>
      document.querySelector("#client-grants-status").textContent === "Saved",
  );
  await stable();
  assert.equal((await api("client_status")).connections[0].granted, 1);
  assert.equal(await page.inputValue("#si-url"), "http://127.0.0.1:7777/v1");
  await page.screenshot({
    path: path.join(out, "combined-settings-grants.png"),
  });
  pass(
    "Real MCP discovery and inline grant saving preserve the service form, window bounds and explicit permissions",
  );
  await page.click("#client-back");
  await page.locator("[data-client-tools]").click();
  await page.waitForSelector("[data-client-tool]");
  assert.equal(
    await page
      .locator("[data-client-tool]")
      .first()
      .locator("select")
      .inputValue(),
    "read",
  );
  await stable();
  await page.locator("[data-client-disconnect]").click();
  await page.waitForFunction(
    () => document.querySelector("#client-tools-panel").hidden,
  );
  await stable();
  assert.equal((await api("client_status")).connections.length, 0);
  assert.equal(await page.inputValue("#si-model"), "unsaved-model-draft");
  await page.fill(
    "#client-url",
    `http://127.0.0.1:${remote.address().port}/denied`,
  );
  await page.click("#client-connect");
  await page.waitForFunction(
    () =>
      document.querySelector("#client-progress").textContent ===
      "Connection failed",
  );
  assert(await page.locator("#client-connect").isEnabled());
  await stable();
  pass(
    "Review, disconnect and failed discovery remain inline and retain service drafts",
  );
  await page.setViewportSize({ width: 800, height: 600 });
  const small = await page.locator(".preferences-dialog").boundingBox();
  assert(
    small.x >= 0 && small.y >= 0 && small.width <= 800 && small.height <= 600,
  );
  await page.locator(".preferences-dialog > footer [data-close]").click();
  assert.equal(await page.locator(".modal").count(), 0);
  pass(
    "Small windows scroll the shared Settings category while keeping Close visible and clickable",
  );
  await page.setViewportSize({ width: 1400, height: 950 });
  await expandRightPane(page);
  if (!(await page.locator("#si-chat:not([hidden])").isVisible()))
    await page.locator(':is(#inspector-chat, [data-pane-section="si"]):visible').click();
  const popout = page.getByRole("button", { name: "Detach AI chat", exact: true });
  await popout.waitFor({ state: "visible" });
  const [popup] = await Promise.all([context.waitForEvent("page"), popout.click()]);
  await popup.waitForSelector("#si-settings");
  await popup.click("#si-settings");
  await page.waitForSelector(".preferences-dialog #client-kind");
  assert.equal(await page.locator(".preferences-dialog").count(), 1);
  assert.equal(await popup.locator(".modal").count(), 0);
  await page.locator(".modal-head [data-close]").click();
  await popup.click("#si-popout");
  pass(
    "Detached chat gear opens the same combined settings in the main workspace",
  );
  assert.deepEqual(report.errors, []);
  assert.equal(report.toolExecutions, 0);
  assert.equal(report.unexpectedServiceConfigurations, 0);
  assert.equal(report.publicRequests, 0);
  report.passed = true;
} catch (e) {
  report.error = String(e);
  throw e;
} finally {
  save();
  await browser?.close();
  server.kill();
  await new Promise((resolve) => remote.close(resolve));
}

async function checkChatLabels(page, api) {
  assert.equal((await api("preferences")).ai_toolbar_si, false);
  assert.equal(await page.locator(".topbar #si").count(), 0);
  assert.equal(await page.locator('[data-pane-section="si"]').getAttribute("aria-label"), "AI chat");
  await page.locator("#settings").click();
  await page.locator("#pref-ai-wording").selectOption("si");
  await page.locator("[data-close]").last().click();
  assert.equal((await api("preferences")).ai_toolbar_si, false);
  assert.equal(await page.locator('[data-pane-section="si"]').getAttribute("aria-label"), "AI chat");
  await page.locator("#settings").click();
  await page.locator("#pref-ai-wording").selectOption("si");
  await page.locator("#save-preferences").click();
  await page.waitForFunction(
    () => document.querySelector('[data-pane-section="si"]')?.getAttribute("aria-label") === "SI chat",
  );
  assert.equal((await api("preferences")).ai_toolbar_si, true);
  await expandRightPane(page);
  await page.locator(':is(#inspector-chat, [data-pane-section="si"]):visible').press("Enter");
  assert.equal(await page.locator("#si-chat-heading").textContent(), "SI");
  assert.equal(
    await page.locator("#si-messages").getAttribute("aria-label"),
    "SI conversation",
  );
  assert.equal(
    await page.locator('[data-pane-section="si"]').getAttribute("aria-label"),
    "SI chat",
  );
  await page.locator("#si-settings").waitFor({state:"visible"});
  const button = await page.locator("#si-settings").boundingBox();
  const glyph = await page.locator("#si-settings svg").boundingBox();
  assert(button.width >= 36 && button.height >= 36);
  assert(glyph.width >= 20 && glyph.height >= 20);
  await page.screenshot({ path: `${out}/si-chat.png` });
  assert.match(
    await page.locator("#si-settings").getAttribute("data-tooltip"),
    /^SI settings/,
  );
  assert.equal(
    await page
      .locator('[data-pane-section="si"]')
      .getAttribute("aria-description"),
    "SI chat",
  );
  await page.locator("#si-settings").click();
  const category = page.locator("#preferences-tab-ai");
  assert.equal(await category.getAttribute("aria-selected"), "true");
  assert.equal(await category.innerText(), "SI chat");
  assert.match(
    await page.locator("#si-service-heading").textContent(),
    /AI service|SI service/,
  );
  await page.locator("[data-close]").last().click();

  await page.reload();
  await page.waitForFunction(
    () => document.querySelector('[data-pane-section="si"]')?.getAttribute("aria-label") === "SI chat",
  );
  await page.locator("#settings").click();
  assert.equal(await page.locator("#pref-ai-wording").inputValue(), "si");
  await page.locator("#pref-ai-wording").selectOption("ai");
  await page.locator("#save-preferences").click();
  await page.waitForFunction(
    () => document.querySelector('[data-pane-section="si"]')?.getAttribute("aria-label") === "AI chat",
  );
  await page.locator(':is(#inspector-chat, [data-pane-section="si"]):visible').press("Enter");
  assert.equal(await page.locator("#si-chat-heading").textContent(), "AI");
  await page.locator("#si-close").click();
  await page.locator("#collapse-right-pane").click();
  await page.locator('[data-pane-section="si"]').press("Enter");
  await page.locator("#si-settings").waitFor({state:"visible"});
  pass(
    "Right-pane AI/SI labels save, survive reload and support cancellation; the toolbar has no duplicate chat entry and the enlarged chat settings button opens Settings",
  );
}
