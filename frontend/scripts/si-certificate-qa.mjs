import { blockExternalRequests, expandRightPane, useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import {
  chromium,
  startLocalServer,
  localServerUrl,
  createApi,
  removeServerProfile,
  recordCheck,
  writeJsonReport,
  root,
} from "./qa-runtime.mjs";
// Real AI settings and isolated dummy credential storage; no provider request or real user credential.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const dir =
  process.env.CHRONOSCOPE_QA_OUT || path.join(root, ".qa/si-certificates/ui");
fs.mkdirSync(dir, { recursive: true });
const profile = fs.mkdtempSync(path.join(dir, "profile-"));

const { server, token } = startLocalServer(profile, { demo: true });
const report = { passed: false, checks: [], errors: [], publicRequests: 0 };
const pass = (name) => recordCheck(report, name);
let browser, api;
try {
  const url = await localServerUrl(server);
  api = createApi(url, token);
  await useOfflineMaps(api, { flatTerrain: true });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1400, height: 950 },
  });
  page.setDefaultTimeout(30000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await blockExternalRequests(page, url, () => report.publicRequests++);
  await openWorkspacePage(page, url, token, { count: 192 });
  const open = async () => {
    await expandRightPane(page);
    if (!(await page.locator("#si-chat:not([hidden])").isVisible()))
      await page.locator(':is(#inspector-chat, [data-pane-section="si"]):visible').click();
    await page.getByRole("button", { name: "AI settings", exact: true }).click();
    await page.waitForSelector("#si-certificate-settings");
  };
  const close = () =>
    page.locator(".preferences-dialog > footer [data-close]").click();
  await open();
  assert.equal(
    await page.locator("#si-certificate-mode").inputValue(),
    "automatic",
  );
  await page.locator("#si-certificate-settings summary").click();
  assert(await page.locator("#si-certificate-identity-field").isHidden());
  const kind = (await api("si_status")).client_certificate_kind;
  const identity =
    kind === "pkcs11"
      ? "pkcs11:token=Fixture%20Card;id=%01;type=cert"
      : kind === "windows-store"
        ? "CurrentUser\\MY\\" + "A".repeat(40)
        : "Fixture authentication";
  await page.selectOption("#si-certificate-mode", "identity");
  assert(await page.locator("#si-certificate-identity-field").isVisible());
  await page.fill("#si-url", "https://si.example.test/v1");
  await page.fill("#si-model", "fixture");
  await page.fill("#si-certificate-identity", identity);
  await page.click("#si-connect");
  await page.waitForFunction(() => !document.querySelector("#si-disconnect").disabled);
  await close();
  let status = await api("si_status");
  assert.deepEqual(status.client_certificate, {
    origin: "https://si.example.test",
    kind,
    identity,
  });
  assert.equal(status.key_present, false);
  pass(
    "SI Connect accepts a platform certificate identity without an API key or network login probe",
  );
  await open();
  await page.locator("#si-certificate-settings summary").click();
  assert.equal(await page.inputValue("#si-certificate-identity"), identity);
  await page.screenshot({ path: path.join(dir, "si-client-certificate.png") });
  await page.fill("#si-url", "https://other.example.test/v1");
  assert.equal(await page.inputValue("#si-certificate-mode"), "automatic");
  assert.equal(await page.inputValue("#si-certificate-identity"), "");
  assert(await page.locator("#si-certificate-identity-field").isHidden());
  pass(
    "Changing service origin clears the prior server's selected certificate",
  );
  await close();
  await api("si_configure", {
    url: "https://si.example.test/v1",
    model: "fixture",
    client_certificate: {
      origin: "https://si.example.test",
      kind: "disabled",
      identity: "",
    },
  });
  await open();
  await page.locator("#si-certificate-settings summary").click();
  assert.equal(await page.inputValue("#si-certificate-mode"), "disabled");
  assert(await page.locator("#si-certificate-identity-field").isHidden());
  await page.selectOption("#si-certificate-mode", "automatic");
  await page.click("#si-connect");
  await page.waitForFunction(() => document.querySelector("#si-certificate-settings summary").textContent.includes("automatic"));
  await close();
  assert.equal((await api("si_status")).client_certificate, null);
  pass(
    "Explicit no-certificate override restores, and returning to default removes it",
  );
  await open();
  await page.locator("#si-certificate-settings summary").click();
  await page.setViewportSize({ width: 1000, height: 650 });
  await page.locator("#si-connect").scrollIntoViewIfNeeded();
  assert(await page.locator("#si-connect").isVisible());
  await page.screenshot({
    path: path.join(dir, "si-certificates-small-window.png"),
  });
  pass(
    "Certificate controls and Connect remain reachable in a small settings window",
  );
  await page.fill("#si-key", "isolated-ui-fixture-key");
  await page.click("#si-connect");
  await page.waitForFunction(() => !document.querySelector("#si-forget-key").hidden);
  status = await api("si_status");
  assert.equal(status.key_saved, true);
  assert.equal(status.auto_connect, true);
  assert.equal(status.key_present, true);
  assert.equal(await page.inputValue("#si-key"), "");
  assert.match(await page.locator("#si-key").getAttribute("placeholder"), /Saved securely/);
  assert(!JSON.stringify(status).includes("isolated-ui-fixture-key"));
  assert(!fs.readFileSync(path.join(profile, "si-connection.json"), "utf8").includes("isolated-ui-fixture-key"));
  await page.click("#si-disconnect");
  await page.waitForFunction(() => document.querySelector("#si-disconnect").disabled);
  assert.equal((await api("si_status")).auto_connect, false);
  await page.click("#si-connect");
  await page.waitForFunction(() => !document.querySelector("#si-disconnect").disabled);
  assert.equal((await api("si_status")).key_present, true);
  await page.click("#si-forget-key");
  await page.waitForFunction(() => document.querySelector("#si-forget-key").hidden);
  status = await api("si_status");
  assert.equal(status.key_saved, false);
  assert.equal(status.connected, false);
  pass("Connect securely saves an isolated key, blank reconnect reuses it, and Forget deletes it without exposing it to JSON");
  assert.deepEqual(report.errors, []);
  assert.equal(report.publicRequests, 0);
  report.passed = true;
} finally {
  if (api) await api("si_disconnect", {forget_key:true}).catch(() => {});
  writeJsonReport(path.join(dir, "report.json"), report, { newline: false });
  await browser?.close();
  await removeServerProfile(server, profile);
}
