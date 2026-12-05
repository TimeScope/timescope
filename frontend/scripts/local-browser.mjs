import { blockExternalRequests, useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, recordCheck, writeJsonReport, root } from "./qa-runtime.mjs";
// Isolated local Rust bridge + offline renderer, shared by focused developer tools.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
export { root };
export async function withLocalApp(name, run, { demo = false, launch = () => chromium.launch() } = {}) {
  const out = process.env.CHRONOSCOPE_QA_OUT || path.join(root, ".qa", name);
  fs.mkdirSync(out, { recursive: true });
  const profile =
    process.env.CHRONOSCOPE_QA_DATA_DIR ||
    fs.mkdtempSync(path.join(out, "profile-"));
  fs.mkdirSync(profile, { recursive: true });
  const { server, connect, token } = startLocalServer(profile, {
    demo,
    frontend: process.env.CHRONOSCOPE_QA_FRONTEND || undefined,
  });
  let browser;
  const errors = [],
    report = { passed: false, checks: [], publicRequests: 0, errors };
  try {
    const { url, api } = await connect();
    await useOfflineMaps(api, { flatTerrain: true, theme: "dark" });
    browser = await launch();
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
    });
    page.setDefaultTimeout(30000);
    page.on("pageerror", (e) => errors.push(e.message));
    await blockExternalRequests(page, url, () => report.publicRequests++);
    await openWorkspacePage(page, url, token);
    const pass = (name) => recordCheck(report, name);
    await run({ page, api, out, root, pass });
    assert.deepEqual(errors, []);
    assert.equal(report.publicRequests, 0);
    report.passed = true;
  } finally {
    writeJsonReport(path.join(out, "report.json"), report);
    await browser?.close();
    server.kill();
  }
}
