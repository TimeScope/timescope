import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { browserOptions, runPaths } from "./qa-config.mjs";
import { blockExternalRequests, useOfflineMaps } from "./workspace-qa-helpers.mjs";

test("Linux can use the image's Playwright browser or an explicit executable", () => {
  const env = { PLAYWRIGHT_BROWSERS_PATH: "/opt/timescope/browsers" };
  assert.equal(browserOptions(env, "linux").executablePath, undefined);
  assert.equal(browserOptions({}, "linux").executablePath, "/usr/bin/chromium");
  env.CHRONOSCOPE_CHROMIUM = "/custom/chrome";
  assert.equal(browserOptions(env, "linux").executablePath, "/custom/chrome");
});

test("One platform policy chooses Metal on Mac and explicit software rendering elsewhere", () => {
  assert(browserOptions({}, "darwin").args.includes("--use-angle=metal"));
  assert.equal(browserOptions({}, "darwin").headless, true);
  assert(
    browserOptions({}, "linux").args.includes("--enable-unsafe-swiftshader"),
  );
  assert.equal(
    browserOptions({ CHRONOSCOPE_CHROMIUM: "/custom/chrome" }, "darwin")
      .executablePath,
    "/custom/chrome",
  );
  assert(
    browserOptions(
      { CHRONOSCOPE_QA_ANGLE: "swiftshader" },
      "darwin",
    ).args.includes("--use-angle=swiftshader"),
  );
  assert.throws(
    () => browserOptions({ CHRONOSCOPE_QA_ANGLE: "typo" }),
    /backend/,
  );
});
test("Hardware probes select a native backend and keep explicit overrides", () => {
  for (const [platform, backend] of [
    ["linux", "vulkan"],
    ["darwin", "metal"],
    ["win32", "d3d11"],
  ]) {
    const options = browserOptions({}, platform, { hardware: true });
    assert(options.args.includes(`--use-angle=${backend}`));
    assert(!options.args.includes("--enable-unsafe-swiftshader"));
    assert.equal(options.headless, platform !== "darwin");
  }
  assert.equal(
    browserOptions({ CHRONOSCOPE_QA_HEADLESS: "1" }, "darwin", {
      hardware: true,
    }).headless,
    true,
  );
  assert.equal(
    browserOptions({ CHRONOSCOPE_QA_HEADLESS: "0" }, "linux").headless,
    false,
  );
  assert.throws(
    () => browserOptions({ CHRONOSCOPE_QA_HEADLESS: "typo" }),
    /HEADLESS/,
  );
  assert(
    browserOptions({ CHRONOSCOPE_QA_HARDWARE: "1" }, "linux").args.includes(
      "--use-vulkan=native",
    ),
  );
  const overridden = browserOptions(
    { CHRONOSCOPE_QA_ANGLE: "swiftshader" },
    "linux",
    { hardware: true },
  );
  assert(overridden.args.includes("--use-angle=swiftshader"));
  assert(!overridden.args.includes("--use-vulkan=native"));
});
test("Explicit run directories win over old shared report locations", () => {
  const result = runPaths("/project", "navigation", {
    CHRONOSCOPE_QA_DATA_DIR: "/run/data",
    CHRONOSCOPE_QA_OUT: "/run/evidence",
    CHRONOSCOPE_QA_SCREENSHOTS: "/run/pixels",
  });
  assert.deepEqual(result, {
    data: path.resolve("/run/data"),
    out: path.resolve("/run/evidence"),
    screenshots: path.resolve("/run/pixels"),
  });
});

test("Offline map fixtures preserve the profile and only flatten terrain on request", async () => {
  const original = {
    theme: "dark",
    terrain_path: "local.cterrain",
    terrain_builtin: true,
    map_layers: ["online"],
    map: { enabled: true, name: "saved service" },
  };
  const writes = [];
  const api = async (command, args) => {
    assert.equal(command, "preferences");
    if (args) writes.push(args.preferences);
    return original;
  };
  assert.equal(await useOfflineMaps(api), original);
  const offline = {
    ...original, basemap: "none", map: { ...original.map, enabled: false }, map_layers: [],
  };
  assert.deepEqual(writes.shift(), offline);
  await useOfflineMaps(api, { flatTerrain: true, theme: "light" });
  assert.deepEqual(writes.shift(), {
    ...offline, theme: "light", terrain_path: null, terrain_builtin: false,
  });
  assert.deepEqual(original.map, { enabled: true, name: "saved service" });
});


test("Browser network guards keep only the exact loopback prefix for HTTP resources", async () => {
  const base = "http://127.0.0.1:8123", blocked = [];
  let handle;
  await blockExternalRequests({ route(pattern, handler) {
    assert.equal(pattern, "**/*");
    handle = handler;
  } }, base, (target) => blocked.push(target));
  for (const [target, expected] of [
    [base + "/assets/view.js", "continue"],
    [base + "4/asset", "abort"],
    ["https://example.invalid/tiles", "abort"],
    ["data:image/png;base64,AA==", "continue"],
  ]) {
    const route = { request: () => ({ url: () => target }), abort: () => "abort", continue: () => "continue" };
    assert.equal(await handle(route), expected);
  }
  assert.deepEqual(blocked, [base + "4/asset", "https://example.invalid/tiles"]);
});
