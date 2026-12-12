import { useOfflineMaps, openWorkspacePage } from "./workspace-qa-helpers.mjs";
import { chromium, startLocalServer, writeJsonReport, root, qaPaths } from "./qa-runtime.mjs";
// Real local Rust + Chromium workflows. No model, hosted runner or public map requests.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";

const out = qaPaths.out;
fs.mkdirSync(out, { recursive: true });
const data =
  process.env.CHRONOSCOPE_QA_DATA_DIR ||
  fs.mkdtempSync(path.join(os.tmpdir(), "chronoscope-welcome-"));
fs.mkdirSync(data, { recursive: true });
const { server, connect, token } = startLocalServer(
  path.join(data, "profile"),
  {
    tokenFile: path.join(data, "token"),
  },
);
const report = { passed: false, checks: [], publicRequests: [], errors: [] };
let browser, page;
try {
  const { url, api } = await connect();
  await useOfflineMaps(api, { auto_save_unsaved: true });
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "no-preference",
  });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  console.log("Local browser connected");
  page.on("pageerror", (e) => report.errors.push(e.message));
  page.on("request", (r) => {
    if (/^https?:/.test(r.url()) && !r.url().startsWith(url))
      report.publicRequests.push(r.url());
  });
  await openWorkspacePage(page, url, token);
  await page.locator("#welcome").waitFor({ state: "visible" });
  const welcome = page.locator("#welcome");
  const checkOpening = async (tab) => {
    const opening = await tab.locator("#welcome").evaluate((el) => [
      getComputedStyle(el).backgroundImage,
      getComputedStyle(el, "::before").opacity,
      getComputedStyle(el, "::after").opacity,
    ]);
    assert.match(opening[0], /meridian-dial/);
    assert.deepEqual(opening.slice(1), ["0", "0"]);
  };
  await checkOpening(page);
  // A previous installation may have saved different session and launch choices.
  await page.evaluate(() => {
    localStorage.setItem("chronoscope-welcome-background-v1", "meridian-dial");
    sessionStorage.setItem("chronoscope-welcome-background-v1", "orbital-clock");
  });
  const launch = await context.newPage();
  try {
    await launch.goto(url + "/#token=" + token);
    await launch.locator("#welcome").waitFor();
    await checkOpening(launch);
  } finally {
    await launch.close();
  }
  await page.reload();
  await welcome.waitFor();
  await checkOpening(page);
  report.checks.push("New launches and reloads start on Meridian even with old rotation preferences");

  const checkFades = async (style) => {
    const layers = await welcome.evaluate(async (el) => {
      const pictures = [null, "::before", "::after"].map((pseudo) => {
        const image = new Image();
        const url = getComputedStyle(el, pseudo).backgroundImage.match(/url\("([^"]+)"\)/)?.[1];
        if (!url) throw Error("Missing welcome artwork");
        image.src = url;
        return image;
      });
      await Promise.all(pictures.map((image) => image.decode()));
      return pictures.map((image) => image.src);
    });
    assert(layers[0].includes(style === "glass" ? "crystal-meridian" : "meridian-dial"));
    assert(layers[1].includes("polar-observatory"));
    assert(layers[2].includes("orbital-clock"));
    // Seek the running CSS animations rather than waiting twenty seconds per style.
    const sample = async (time, expected, capture) => {
      const result = await welcome.evaluate((el, time) => {
        const slides = el.getAnimations({ subtree: true }).filter((a) =>
          a.animationName?.startsWith("welcome-"));
        const states = slides.map((a) => a.playState);
        for (const slide of slides) {
          slide.pause();
          slide.currentTime = time;
        }
        const opacity = (pseudo) => Number(getComputedStyle(el, pseudo).opacity);
        return { states, blend: [opacity("::before"), opacity("::after")] };
      }, time);
      if (time === 0) assert.deepEqual(result.states, ["running", "running"]);
      assert(result.blend.every((value, i) => Math.abs(value - expected[i]) < 0.01),
        `${style} at ${time} ms: expected ${expected}, got ${result.blend}`);
      if (capture) await page.screenshot({ path: path.join(out, `welcome-${style}-${capture}.png`) });
    };
    await sample(0, [0, 0]);
    await sample(5000, [0, 0]);
    await sample(5833, [0.5, 0], "fade");
    await sample(6667, [1, 0], "polar");
    await page.locator("#welcome-open").focus();
    await sample(11666, [1, 0]);
    await sample(12500, [1, 0.5]);
    await sample(15000, [0, 1]);
    await sample(18333, [0, 1]);
    await sample(19167, [0, 0.5]);
    await sample(20000, [0, 0]);
    assert.equal(await page.evaluate(() => document.activeElement.id), "welcome-open");
    report.checks.push(`${style} holds each picture for five seconds and crossfades through the loop without disturbing focus`);
  };
  await checkFades("classic");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => document.querySelector("#welcome").getAnimations({ subtree: true }).length === 0);
  assert.match(await welcome.evaluate((el) => getComputedStyle(el).backgroundImage), /meridian-dial/);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  report.checks.push("Reduced motion keeps only the opening picture");
  assert.equal(await page.locator(".workspace").getAttribute("inert"), "");
  assert.equal(await page.locator("[data-recent]").count(), 0);
  const glassButton = page.getByRole("button", { name: "Liquid Glass", exact: true });
  const verifyMaterial = async (enabled) => {
    await page.waitForFunction((expected) => {
      const welcome = document.querySelector("#welcome");
      const scene = document.querySelector("#scene");
      const style = getComputedStyle(scene);
      const canvas = window.__chronoscope?.view?.viewer?.canvas.getBoundingClientRect();
      const bounds = (expected ? document.querySelector("#app") : scene).getBoundingClientRect();
      return document.documentElement.hasAttribute("data-liquid-glass") === expected
        && !document.querySelector(".scene-backdrop")
        && canvas && ["top", "right", "bottom", "left"].every(edge => Math.abs(canvas[edge] - bounds[edge]) < 1)
        && style.borderRadius === "0px"
        && style.boxShadow === "none"
        && style.backdropFilter === "none"
        && getComputedStyle(document.querySelector(".view-switch")).display === (expected ? "flex" : "contents")
        && getComputedStyle(welcome).backgroundImage.includes(expected ? "crystal-meridian" : "meridian-dial");
    }, enabled);
    assert.equal(await glassButton.getAttribute("aria-pressed"), String(enabled));
    assert.equal((await api("preferences")).liquid_glass, enabled);
  };
  await verifyMaterial(false);
  await page.locator("#settings").click();
  const glassOption = page.getByRole("checkbox", { name: "Use Liquid Glass" });
  assert.equal(await glassOption.isChecked(), false);
  await glassOption.check();
  await page.getByRole("button", { name: "Close without saving preferences" }).click();
  await verifyMaterial(false);
  for (const enabled of [true, false]) {
    await page.locator("#settings").click();
    assert.equal(await glassOption.isChecked(), !enabled);
    await glassOption.setChecked(enabled);
    await page.locator("#save-preferences").click();
    await verifyMaterial(enabled);
    await page.reload();
    await page.locator("#welcome").waitFor();
    await verifyMaterial(enabled);
  }
  report.checks.push("Liquid Glass defaults off, respects Cancel, and restores each saved style after reload");
  assert.equal(await glassButton.evaluate((button) => button.previousElementSibling?.id), "theme");
  const originalTheme = (await api("preferences")).theme;
  await glassButton.click();
  await verifyMaterial(true);
  assert.equal((await api("preferences")).theme, originalTheme);
  await page.reload();
  await verifyMaterial(true);
  await checkFades("glass");
  await page.locator("#settings").click();
  assert.equal(await glassOption.isChecked(), true);
  await page.getByRole("button", { name: "Close without saving preferences" }).click();
  await glassButton.press("Space");
  await verifyMaterial(false);
  report.checks.push("The toolbar toggle shares the saved Settings preference and supports keyboard activation");
  await page.locator("#welcome-help").click();
  await page.locator('.modal-backdrop [role="dialog"]').waitFor();
  await page.keyboard.press("Shift+Tab");
  assert(
    await page.evaluate(
      () => !!document.activeElement.closest('[role="dialog"]'),
    ),
  );
  await page.keyboard.press("Escape");
  assert.equal(
    await page.evaluate(() => document.activeElement.id),
    "welcome-help",
  );
  await page.locator("#welcome-demo").click();
  await page.locator("[data-demo-id]").first().waitFor();
  await page.keyboard.press("Escape");
  assert.equal(
    await page.evaluate(() => document.activeElement.id),
    "welcome-demo",
  );
  report.checks.push(
    "Empty welcome offers real demos/help; dialog Tab is contained and Escape returns focus",
  );
  const source = path.join(data, "welcome.csv");
  fs.writeFileSync(
    source,
    "entity,time,lat,lon\nA,2026-10-24T12:00:00Z,40,-70\n",
  );
  page.once("dialog", (d) => d.accept(source));
  await page.locator("#welcome-open").click();
  await page.locator("#review-import").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#welcome").isVisible(), true);
  assert.equal((await api("snapshot")).count, 0);
  report.checks.push(
    "Cancelling Open/import preserves the empty welcome and publishes no Events",
  );
  for (const [width, theme] of [
    [1440, "light"],
    [820, "dark"],
    [420, "light"],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    if (
      (await page.evaluate(() => document.documentElement.dataset.theme)) !==
      theme
    )
      await page.locator("#theme").click();
    await page.waitForFunction(
      (t) => document.documentElement.dataset.theme === t,
      theme,
    );
    await page.waitForTimeout(250);
    assert(
      await page
        .locator(".welcome-scroll")
        .evaluate((e) => e.scrollWidth <= e.clientWidth),
    );
    await page.screenshot({
      path: path.join(out, `welcome-${width}-${theme}.png`),
      animations: "disabled",
    });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const valid = path.join(
    root,
    "samples/atlantic-hurricanes-2016-2025.chronoscope",
  );
  const missing = path.join(data, "missing.chronoscope");
  await page.evaluate(
    ({ valid, missing }) =>
      localStorage.setItem(
        "chronoscope-recent-workspaces-v1",
        JSON.stringify([
          {
            path: missing,
            name: "Unavailable study",
            count: 10,
            updated: Date.now(),
          },
          {
            path: valid,
            name: "Atlantic hurricanes",
            count: 3568,
            updated: Date.now(),
          },
        ]),
      ),
    { valid, missing },
  );
  await page.reload();
  await page.locator('[data-recent="0"]').waitFor();
  await page.locator('[data-recent="0"]').click();
  await page.locator(".toast.error").waitFor();
  assert.equal(await page.locator("#welcome").isVisible(), true);
  // This deliberately exercised missing-file error is not an uncaught page error.
  await page.locator('[data-recent="1"]').click();
  await page.waitForFunction(
    () => window.__chronoscope.snapshot.count === 3568,
  );
  assert.equal(await page.locator("#welcome").isVisible(), false);
  assert.equal(await welcome.evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
  await glassButton.click();
  await page.waitForFunction(() =>
    document.elementFromPoint(innerWidth / 2, 2) === window.__chronoscope.view.viewer.canvas,
  );
  await glassButton.click();
  await page.waitForFunction(() => !document.documentElement.hasAttribute("data-liquid-glass"));
  report.checks.push("The exposed workspace above the floating toolbar receives map input");
  const saved = path.join(data, "My saved study.chronoscope");
  page.once("dialog", (d) => d.accept(saved));
  await page.evaluate(() => window.__chronoscope.saveWorkspace(true));
  assert(fs.existsSync(saved));
  const recent = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("chronoscope-recent-workspaces-v1")),
  );
  assert.equal(recent[0].path, saved);
  assert.equal(recent[0].count, 3568);
  await page.reload();
  await page.waitForFunction(
    () => window.__chronoscope?.snapshot?.count === 3568,
  );
  assert.equal(await page.locator("#welcome").isVisible(), false);
  report.checks.push(
    "Real recent workspaces open; missing files retain welcome; successful saves persist exact paths/counts through reload",
  );
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.publicRequests, []);
  report.passed = true;
  console.log("PASS", report.checks);
} finally {
  writeJsonReport(path.join(out, "report.json"), report, { newline: false });
  await browser?.close();
  server.kill();
}
