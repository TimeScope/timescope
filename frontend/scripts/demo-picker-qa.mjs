import assert from "node:assert/strict";
import path from "node:path";
import { withLocalApp } from "./local-browser.mjs";
import { revealDemo } from "./demo-picker.mjs";

const expected = [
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
  const { demos } = await api("demo_catalog");
  assert.deepEqual(demos.map(demo => {
    assert.equal(demo.previews.length, 1);
    const [hero] = demo.previews;
    return [demo.id, hero.key, hero.view_index];
  }), expected);
  const picker = page.locator(".demo-picker");
  const scroller = picker.locator(".demo-scroll");
  const openPicker = async () => {
    await page.click("#help");
    await page.click("#demo-datasets");
    await picker.waitFor();
    await page.waitForFunction(
      n => document.querySelectorAll('.demo-preview-image[data-preview-ready="true"] img').length === n &&
        [...document.querySelectorAll(".demo-preview img")].every(image => image.naturalWidth === 480),
      expected.length,
      { polling: 100 },
    );
  };
  await openPicker();
  assert.deepEqual(
    await page.locator("[data-demo-id]").evaluateAll(buttons => buttons.map(button => button.dataset.demoId)),
    expected.map(([id]) => id),
  );
  assert.equal(await page.locator("#demo-next,#demo-previous,.demo-pagination").count(), 0);
  await scroller.press("End");
  await page.waitForFunction(() => document.querySelector(".demo-scroll").scrollTop > 0);
  const last = await revealDemo(page, expected.at(-1)[0]);
  assert(await last.evaluate(button => {
    const item = button.getBoundingClientRect();
    const visible = button.closest(".demo-scroll").getBoundingClientRect();
    return item.top >= visible.top && item.bottom <= visible.bottom + 1;
  }));
  pass("All ten demos are available in picker order, with keyboard access to the last card");

  for (const theme of ["dark", "light"]) {
    await page.keyboard.press("Escape");
    if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== theme)
      await page.click("#theme");
    await openPicker();
    for (const [width, height] of [[1400, 950], [820, 650], [420, 850]]) {
      await page.setViewportSize({ width, height });
      await scroller.evaluate(el => { el.scrollTop = 0; });
      for (const glass of [false, true]) {
        await page.evaluate(value => document.documentElement.toggleAttribute("data-liquid-glass", value), glass);
        const layout = await picker.evaluate(dialog => {
          const list = dialog.querySelector(".demo-scroll");
          const cards = [...dialog.querySelectorAll(".demo-card")];
          const boxes = cards.map(card => card.getBoundingClientRect());
          return {
            oneColumn: boxes.every((box, index) =>
              box.left === boxes[0].left && (index === 0 || box.top >= boxes[index - 1].bottom)),
            noOverflow: dialog.scrollWidth <= dialog.clientWidth && list.scrollWidth <= list.clientWidth,
            scrollable: list.scrollHeight > list.clientHeight,
            allClosed: cards.every(card => !card.querySelector("details").open),
            railCropped: cards.every(card => {
              const frame = card.querySelector(".demo-preview-image").getBoundingClientRect();
              const image = card.querySelector(".demo-preview img").getBoundingClientRect();
              return image.right - frame.right >= image.width * 0.17;
            }),
            streetCredits: cards
              .filter(card => card.querySelector(".demo-preview-credit"))
              .map(card => card.querySelector(".demo-preview").dataset.demoId)
              .join(",") === "noaa-ais,animal-gps,local-wildlife",
            fullWidthHero: cards.every(card => {
              const frame = card.querySelector(".demo-preview-image").getBoundingClientRect();
              const caption = card.querySelector(".demo-preview-label").getBoundingClientRect();
              const style = getComputedStyle(card);
              const contentWidth = card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
              return card.querySelectorAll(".demo-preview").length === 1 &&
                Math.abs(frame.width - contentWidth) <= 1 && caption.top >= frame.bottom - 0.5;
            }),
          };
        });
        assert(Object.values(layout).every(Boolean), JSON.stringify({ theme, width, glass, layout }));
      }
      await page.evaluate(() => document.documentElement.removeAttribute("data-liquid-glass"));
      if (theme === "light" && width === 420) {
        await picker.screenshot({ path: path.join(out, "demo-picker-mobile.png"), animations: "disabled" });
      }
    }
    await page.setViewportSize({ width: 1400, height: 950 });
  }
  pass("Full-width heroes omit the navigation rail and keep Streets credits in both appearances");

  await page.keyboard.press("Escape");
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== "dark") await page.click("#theme");
  await openPicker();
  for (const [id, filename] of [
    ["ancient-y-dna", "demo-picker-top.png"],
    ["hurricanes", "demo-picker-hurricanes.png"],
    ["local-wildlife", "demo-picker-wildlife.png"],
    ["earthquakes", "demo-picker-earthquakes.png"],
    ["starlink-orbits", "demo-picker-bottom.png"],
  ]) {
    const card = picker.locator(".demo-card").filter({ has: page.locator(`[data-demo-id="${id}"]`) });
    await card.evaluate(el => {
      const list = el.closest(".demo-scroll");
      list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top;
    });
    await picker.screenshot({ path: path.join(out, filename), animations: "disabled" });
  }

  const demo = demos.find(entry => entry.id === "local-wildlife");
  const target = await revealDemo(page, demo.id);
  const card = picker.locator(".demo-card").filter({ has: target });
  await card.locator("summary").click();
  assert(await card.locator(".demo-source").isVisible());
  assert((await card.textContent()).includes(demo.description));
  assert((await card.textContent()).includes(demo.license));

  for (const [id, count, mode] of [["local-wildlife", 3439, "map"], ["hurricanes", 3568, "globe"], ["earthquakes", 8500, "globe"]]) {
    if (id !== demo.id) await openPicker();
    await (await revealDemo(page, id)).click();
    if (await page.locator("#unsaved-discard").isVisible()) await page.click("#unsaved-discard");
    await page.waitForFunction(
      ({ count, mode }) => window.__chronoscope?.snapshot?.count === count &&
        !window.__chronoscope.busy && window.__chronoscope.view.mode === mode,
      { count, mode },
      { polling: 100 },
    );
    const snapshot = await api("snapshot", { compact: true });
    assert.equal(snapshot.scene.mode, mode);
    assert.equal(snapshot.count, count);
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
