import { expandRightPane } from "./workspace-qa-helpers.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";
import { revealDemo } from "./demo-picker.mjs";

const expected = [
  ["columbia-gorge", "globe", 0],
  ["ancient-y-dna", "time", 1],
  ["flight-altitude", "time", 1],
  ["hurricanes", "globe", 4],
  ["noaa-ais", "map", 1],
  ["animal-gps", "time", 0],
  ["local-wildlife", "map", 1],
  ["stork-migration", "map", 1],
  ["elephant-seals", "map", 1],
  ["earthquakes", "globe", 0],
  ["starlink-orbits", "globe", 0],
];

await withLocalApp("demo-picker", async ({ page, api, out, pass }) => {
  await api("wmts_access", { settings: { offline: true } });
  const { demos } = await api("demo_catalog");
  assert.deepEqual(demos.map(demo => {
    assert.equal(demo.previews.length, 1);
    const [hero] = demo.previews;
    return [demo.id, hero.key, hero.view_index];
  }), expected);
  const picker = page.locator(".demo-picker");
  const carousel = picker.locator(".demo-carousel");
  const active = carousel.locator(".demo-preview");
  const strip = picker.locator(".demo-thumbnails");
  const scrollLeft = picker.getByRole("button", { name: "Scroll previews left" });
  const scrollRight = picker.getByRole("button", { name: "Scroll previews right" });
  const thumbnails = strip.locator(".demo-thumbnail");
  const readyToView = () => page.waitForFunction(() => {
    const images = [...document.querySelectorAll(".demo-carousel img")];
    return images.length === document.querySelectorAll(".demo-thumbnail").length + 1 && images.every((image) =>
      image.naturalWidth === 480 && image.closest(".demo-preview-image").dataset.previewReady === "true",
    );
  });
  const openPicker = async () => {
    await page.click("#help");
    await page.click("#demo-datasets");
    await picker.waitFor();
    await readyToView();
  };
  await openPicker();
  assert.equal(await active.getAttribute("data-demo-id"), expected[0][0]);
  assert.deepEqual(await thumbnails.evaluateAll(buttons =>
    buttons.map(button => button.dataset.demoThumbnail)), expected.map(([id]) => id));
  assert(await scrollLeft.isDisabled());
  assert(await scrollRight.isEnabled());
  await scrollRight.click();
  await picker.locator('[data-demo-scroll="left"][aria-disabled="false"]').waitFor();
  assert(await strip.evaluate(element => element.scrollLeft > 0));
  assert.equal(await active.getAttribute("data-demo-id"), expected[0][0]);
  await scrollLeft.click();
  await picker.locator('[data-demo-scroll="left"][aria-disabled="true"]').waitFor();
  assert.equal(await strip.evaluate(element => element.scrollLeft), 0);
  pass("The visible scroll buttons browse more thumbnails without changing the selected demo");
  await thumbnails.nth(5).locator("img").click();
  assert.equal(await active.getAttribute("data-demo-id"), expected[5][0]);
  assert.equal(await thumbnails.nth(5).getAttribute("aria-pressed"), "true");
  assert.equal(await thumbnails.nth(0).getAttribute("aria-pressed"), "false");
  await thumbnails.nth(5).press("ArrowRight");
  assert.equal(await active.getAttribute("data-demo-id"), expected[6][0]);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.demoThumbnail), expected[6][0]);
  await active.press("Home");
  assert.equal(await active.getAttribute("data-demo-id"), expected[0][0]);
  assert.equal(await page.evaluate(() => document.activeElement.className), "demo-preview");
  await active.press("ArrowLeft");
  assert.equal(await active.getAttribute("data-demo-id"), expected.at(-1)[0]);
  await active.press("ArrowRight");
  assert.equal(await active.getAttribute("data-demo-id"), expected[0][0]);
  await active.press("End");
  assert.equal(await active.getAttribute("data-demo-id"), expected.at(-1)[0]);
  assert.equal((await api("snapshot", { compact: true })).count, 0);
  pass("Click a thumbnail to jump directly to a demo, or use keyboard navigation with wraparound");

  for (const theme of ["dark", "light"]) {
    await page.keyboard.press("Escape");
    if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== theme)
      await page.click("#theme");
    await openPicker();
    await revealDemo(page, "local-wildlife");
    await readyToView();
    assert(await carousel.locator(".demo-preview-credit").isVisible());
    for (const [width, height] of [[1400, 950], [1000, 700], [820, 650], [420, 850], [820, 480]]) {
      await page.setViewportSize({ width, height });
      for (const glass of [false, true]) {
        await page.evaluate(value => document.documentElement.toggleAttribute("data-liquid-glass", value), glass);
        const layout = await picker.evaluate(dialog => {
          const scroller = dialog.querySelector(".demo-carousel");
          const strip = dialog.querySelector(".demo-thumbnails");
          const previews = [...dialog.querySelectorAll(".demo-preview-image")];
          const [hero, ...miniatures] = previews.map(frame => frame.getBoundingClientRect());
          const body = scroller.getBoundingClientRect();
          const dialogWidth = dialog.getBoundingClientRect().width;
          const rail = strip.getBoundingClientRect();
          const credit = dialog.querySelector(".demo-preview-credit").getBoundingClientRect();
          const caption = dialog.querySelector(".demo-description").getBoundingClientRect();
          const visible = miniatures.filter(frame => frame.left >= rail.left && frame.right <= rail.right).length;
          return {
            noOverflow: dialog.scrollWidth <= dialog.clientWidth + 1 && scroller.scrollWidth <= scroller.clientWidth + 1,
            compactPicker: dialogWidth <= 601 && hero.width <= 480,
            oneCenter: dialog.querySelectorAll(".demo-card").length === 1,
            largeCenter: hero.width > 2 * Math.max(...miniatures.map(frame => frame.width)),
            belowDescription: miniatures.every(frame => frame.top > caption.bottom),
            previewCount: visible >= (innerWidth >= 600 ? 4 : 3) && visible <= 5,
            moreToBrowse: strip.scrollWidth > strip.clientWidth,
            controlsBelowDescription: [...dialog.querySelectorAll(".demo-rail-arrow")].every(button => {
              const rect = button.getBoundingClientRect();
              return rect.width >= 28 && rect.top > caption.bottom && rect.bottom <= body.bottom + 1;
            }),
            stripVisible: rail.bottom <= body.bottom + 1,
            creditVisible: credit.bottom <= body.bottom + 1,
            previewCropMatchesAsset: previews.every(frame => {
              const element = frame.querySelector("img");
              const image = element.getBoundingClientRect();
              const bounds = frame.getBoundingClientRect();
              if (element.getAttribute("src") === "/demos/columbia-gorge-globe.jpg")
                return Math.abs(image.left - bounds.left) < 1 && Math.abs(image.right - bounds.right) < 1;
              return image.right - bounds.right >= image.width * 0.17;
            }),
          };
        });
        assert(Object.values(layout).every(Boolean), JSON.stringify({ theme, width, height, glass, layout }));
      }
      await page.evaluate(() => document.documentElement.removeAttribute("data-liquid-glass"));
      if (width === 420) {
        await active.press("End");
        await readyToView();
        assert(await strip.evaluate(element => element.scrollLeft > 0));
        await picker.locator('[data-demo-scroll="right"][aria-disabled="true"]').waitFor();
        assert(await thumbnails.last().evaluate(button =>
          button.getBoundingClientRect().right <= button.parentElement.getBoundingClientRect().right));
        await active.press("Home");
        await readyToView();
        assert.equal(await strip.evaluate(element => element.scrollLeft), 0);
        if (theme === "light")
          await picker.screenshot({ path: path.join(out, "demo-picker-mobile.png"), animations: "disabled" });
      }
    }
    await page.setViewportSize({ width: 1400, height: 950 });
  }
  pass("A compact picker shows up to five thumbnails, plus scroll controls for the remaining demos");

  await page.keyboard.press("Escape");
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== "dark") await page.click("#theme");
  await openPicker();
  for (const [id, filename] of [
    ["ancient-y-dna", "demo-picker-first.png"],
    ["hurricanes", "demo-picker-hurricanes.png"],
    ["local-wildlife", "demo-picker-wildlife.png"],
    ["earthquakes", "demo-picker-earthquakes.png"],
    ["starlink-orbits", "demo-picker-last.png"],
  ]) {
    await revealDemo(page, id);
    await readyToView();
    await picker.screenshot({ path: path.join(out, filename), animations: "disabled" });
  }

  const demo = demos.find(entry => entry.id === "local-wildlife");
  await revealDemo(page, demo.id);
  const card = picker.locator(".demo-card");
  assert.equal(await card.locator(".demo-description").textContent(), demo.description);
  await card.locator("summary").click();
  assert(await card.locator(".demo-source").isVisible());
  assert((await card.textContent()).includes(demo.license));

  for (const [id, count, mode] of [
    ["local-wildlife", 3439, "map"],
    ["hurricanes", 3568, "globe"],
    ["earthquakes", 8500, "globe"],
    ["ancient-y-dna", 1708, "space-time"],
  ]) {
    if (id === "ancient-y-dna") await page.setViewportSize({ width: 1680, height: 1050 });
    if (id !== demo.id) await openPicker();
    const hero = await revealDemo(page, id);
    if (id === "ancient-y-dna") await page.screenshot({ path: path.join(out, "official-demo-picker.png") });
    await hero.click();
    const waitForDemo = allowDiscard => page.waitForFunction(
      ({ count, mode, allowDiscard }) => {
        const app = window.__chronoscope;
        const discard = document.querySelector("#unsaved-discard");
        return (allowDiscard && discard?.getClientRects().length) ||
          (app?.snapshot?.count === count && !app.busy && app.view.mode === mode);
      },
      { count, mode, allowDiscard },
      { polling: 100 },
    );
    try {
      await waitForDemo(true);
      const discard = page.locator("#unsaved-discard");
      if (await discard.isVisible()) {
        await discard.click();
        await waitForDemo(false);
      }
    } catch (error) {
      const state = await page.evaluate(() => {
        const app = window.__chronoscope;
        return { count: app.snapshot.count, mode: app.view.mode, busy: app.busy, status: app.statusMessage };
      });
      throw new Error(`Demo ${id} did not open: ${JSON.stringify(state)}`, { cause: error });
    }
    const snapshot = await api("snapshot", { compact: true });
    assert.equal(snapshot.scene.mode, mode);
    assert.equal(snapshot.count, count);
    if (id === "ancient-y-dna") await checkAncientDates({ page, api, pass }, snapshot);
    if (id === "hurricanes") {
      assert.equal(snapshot.scene.globe_time, false);
      assert.equal(snapshot.scene.display.show_tracks, true);
      assert.equal(snapshot.scene.display.show_points, false);
    }
    if (id === "earthquakes") {
      assert.equal(snapshot.scene.measurement.palette, "amber");
      assert.equal(snapshot.scene.display.point_scale, 0.95);
    }
  }
  pass("Hero buttons open their saved Map and Globe views, and source details remain accessible");
});

async function checkAncientDates({ page, api, pass }, time) {
  assert.equal(time.visible, 964);
  assert.equal((await api("workspace_status")).source, null);
  pass(
    "Official picker opens the credited Eurasian demo in its saved regional Time view",
  );

  await page.evaluate(async () => {
    const c = window.__chronoscope;
    const r = await c.call("restore_view", { index: 9 });
    await c.restoreScene(r.scene);
  });
  assert.equal((await api("snapshot", { compact: true })).visible, 1031);
  const records = (await api("events", { limit: 20 })).events;
  assert(records.every((e) => e.attrs.y_assignment_tree === "AADR v66.p1 / ISOGG v15.73"));
  pass("The full demo retains its consistent AADR nomenclature subset");

  const bce = records.find((record) => new Date(record.time * 1000).toISOString().startsWith("-"));
  assert(bce, "The selected fixture includes a BCE date");
  await api("select", { ids: [bce.id] });
  await page.evaluate(() => window.__chronoscope.refresh());
  await expandRightPane(page);
  await page.locator('[data-tab="inspect"]').click();
  assert.match(await page.inputValue("#edit-time"), /^-\d{6}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  const note = "QA note on a BCE record";
  await page.fill("#edit-note", note);
  await page.click("#apply-edit");
  await page.waitForFunction(async ({ id, note }) =>
    (await window.__chronoscope.call("events", { id })).events[0]?.note === note,
    { id: bce.id, note },
  );
  assert.equal((await api("events", { id: bce.id })).events[0].time, bce.time);
  pass("Editing a BCE event note preserves the exact original time");
}
