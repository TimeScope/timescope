import { withLocalApp } from "./local-browser.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

await withLocalApp("import-layers", async ({ page, api, out, pass }) => {
  await page.locator("#welcome-empty").click();
  const open = async (name, csv = "entity,time,latitude,longitude\nA,2026-10-31T12:00:00Z,40,-73\n") => {
    const file=path.join(out,name);
    fs.writeFileSync(file, csv);
    page.once("dialog",dialog=>dialog.accept(file));
    await page.locator("#open").click();
    await page.locator("#review-import").waitFor();
  };
  const commit = async () => {
    await page.locator("#review-import").click();
    await page.waitForFunction(() => document.querySelector("#commit-import")?.disabled === false);
    await page.locator("#commit-import").click();
    await page.locator("#import-dialog").waitFor({state:"detached"});
    await page.waitForFunction(()=>!window.__chronoscope.busy);
  };
  await importDmsLayer({ page, api, out, pass }, open, commit);
  const first=(await api("snapshot")).layers[0].source;
  await open("second.csv");
  assert.equal(await page.locator("#use-mapping").count(), 0);
  assert(!(await page.locator("#remember-mapping").isChecked()));
  await page.locator("#remember-mapping").check();
  if (!(await page.locator("#time-offset").isVisible()))
    await page.locator("#import-advanced > summary").click();
  await page.locator("#time-offset").fill("60");
  await page.locator("#import-target-layer").selectOption(first);
  assert(await page.locator("#append-import").isChecked());
  assert(await page.locator("#append-import").isDisabled());
  await commit();
  let snapshot=await api("snapshot");
  assert.equal(snapshot.count,2);assert.equal(snapshot.layers.length,1);
  const rows=await api("query",{limit:10});
  assert(rows.events.some(row=>row.attrs.chronoscope_original_source==="second.csv / CSV"));
  pass("Destination layer merges a second file into one layer and retains source provenance");
  await open("third.csv", "longitude,TIME,entity,latitude\n-74,2026-10-31T13:00:00Z,New,41\n");
  assert.equal(await page.locator("#import-target-layer").inputValue(), "");
  await page.locator("#import-dialog").screenshot({ path: path.join(out, "mapping-match.png") });
  await page.locator("#review-import").click();
  await page.waitForFunction(() => !document.querySelector("#commit-import").disabled);
  await page.locator("#reuse-layer").click();
  assert.equal(await page.locator("#import-target-layer").inputValue(), first);
  assert(await page.locator("#append-import").isDisabled());
  assert(await page.locator("#commit-import").isDisabled());
  assert.equal(await page.locator("#time-offset").inputValue(), "60");
  assert.equal(await page.locator("#import-map-lon").inputValue(), "0");
  assert.equal(await page.locator("#import-map-entity").inputValue(), "2");
  const memory = await page.evaluate(() => localStorage.getItem("timescope-import-mappings-v1"));
  assert(!memory.includes("second.csv") && !memory.includes("dms.csv") && !memory.includes("2026-10"));
  await page.locator("#forget-mapping").click();
  assert.equal(await page.locator("#use-mapping").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("timescope-import-mappings-v1")), "[]");
  await page.locator("#import-target-layer").selectOption("");
  pass("Opt-in reuse remaps reordered columns and conversions, offers the previous layer, invalidates review and forgets the template");
  await page.locator("#append-import").check();
  await commit();
  snapshot=await api("snapshot");
  assert.equal(snapshot.layers.length,2);assert.equal(snapshot.count,3);
  await page.locator(`[data-layer-source="${first}"]`).click({button:"right"});
  await page.locator("#show-only-layer").click();
  await page.waitForFunction((first)=>window.__chronoscope.snapshot.layers.every(l=>l.enabled===(l.source===first)),first);
  assert.equal((await api("snapshot")).visible,2);
  const third=snapshot.layers.find(l=>l.source!==first).source;
  await page.locator(`[data-layer-source="${third}"] [data-layer-menu]`).click();
  await page.locator("#show-only-layer").click();
  await page.waitForFunction((third)=>window.__chronoscope.snapshot.layers.every(l=>l.enabled===(l.source===third)),third);
  assert.equal((await api("snapshot")).visible,1);
  await page.screenshot({path:path.join(out,"show-only-layer.png")});
  pass("Right-click and ellipsis Show only this layer both hide other data layers and enable the chosen layer");
  const geo=path.join(out,"reference.geojson");
  fs.writeFileSync(geo,JSON.stringify({type:"FeatureCollection",features:[{type:"Feature",properties:{name:"reference"},geometry:{type:"Point",coordinates:[-73,40]}}]}));
  const loaded=await api("gis_load",{path:geo});
  await page.reload();
  await page.waitForFunction(()=>window.__chronoscope?.snapshot && !window.__chronoscope.busy);
  await page.locator(`[data-layer-source="${first}"] [data-layer-menu]`).click();
  await page.locator("#show-only-layer").click();
  await page.waitForFunction(()=>window.__chronoscope.snapshot.gis_layers.every(l=>!l.enabled));
  const gis=(await api("gis_layers")).layers[0];
  await page.locator(`[data-gis-id="${gis.id}"] [data-gis-options]`).click();
  await page.locator("#gis-layer-only").click();
  await page.waitForFunction(()=>window.__chronoscope.snapshot.layers.every(l=>!l.enabled) && window.__chronoscope.snapshot.gis_layers.every(l=>l.enabled));
  pass("Show only this layer also isolates GIS layers and hides other Event/GIS layers");
  const layerCard = (source) => page.locator(`[data-layer-source="${source}"]`);
  const actionMenu = (text) => page.getByRole("menuitem", { name: text, exact: true });
  const exportAction = () => actionMenu("Export Selected Features");
  await layerCard(third).click({ button: "right" });
  assert(await exportAction().isDisabled());
  await actionMenu("Show only this layer").click();
  await page.waitForFunction(
    (source) => window.__chronoscope.snapshot.layers.find((layer) => layer.source === source)?.enabled,
    third,
  );
  await layerCard(third).getByRole("button", { name: "Layer options" }).click();
  await actionMenu("Open attribute table").click();
  await page.locator("#table-body [data-event]").first().click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 1);
  await layerCard(first).click({ button: "right" });
  assert(await exportAction().isDisabled());
  await page.keyboard.press("Escape");
  await layerCard(third).click({ button: "right" });
  // A viewport refresh while the menu is open must not dismiss it.
  await page.evaluate(() => window.__chronoscope.loadRasters());
  await exportAction().click();
  const eventCopy = `${third} — Selected`;
  await layerCard(eventCopy).waitFor();
  const exported = await api("query", { source: eventCopy, apply_filter: false });
  assert.equal(exported.count, 1);
  const original = (await api("query", { source: third, apply_filter: false })).events[0];
  assert.deepEqual(exported.events[0], {
    ...original, source: eventCopy, id: exported.events[0].id,
  });
  assert.notEqual(original.id, exported.events[0].id);
  pass("Right-click exports an Event-table selection and enables only the selected layer's action");

  await page.locator("#clear").click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count === 0);
  await page.locator("#select-all").click();
  await page.waitForFunction(() => window.__chronoscope.snapshot.selected_count > 0);
  await layerCard(third).getByRole("button", { name: "Layer options" }).click();
  await exportAction().click();
  await layerCard(`${eventCopy} (2)`).waitFor();
  pass("Ellipsis exports Events selected with Select visible and gives repeats unique names");

  const gisCard = page.locator(`[data-gis-id="${gis.id}"]`);
  await gisCard.getByRole("button", { name: "GIS layer options" }).click();
  assert(await exportAction().isDisabled());
  await actionMenu("Open attribute table").click();
  await page.locator("#table-body [data-gis-row]").first().click();
  await page.waitForFunction((id) =>
    window.__chronoscope.snapshot.gis_layers.find((layer) => layer.id === id).selected.length === 1,
    gis.id,
  );
  await gisCard.getByRole("button", { name: "GIS layer options" }).click();
  await exportAction().click();
  await page.getByRole("group", { name: `${gis.name} — Selected`, exact: true }).waitFor();
  const exportedGis = (await api("gis_layers")).layers.find((layer) => layer.name === `${gis.name} — Selected`);
  assert.deepEqual(
    (await api("gis_table", { id: exportedGis.id })).rows,
    (await api("gis_table", { id: gis.id })).rows,
  );
  await page.waitForFunction((id) => window.__chronoscope.view.gis.loaded.has(id), exportedGis.id);
  await gisCard.click({ button: "right" });
  await exportAction().click();
  await page.getByRole("group", { name: `${gis.name} — Selected (2)`, exact: true }).waitFor();
  pass("Both GIS layer menus export selected rows with geometry and attributes into rendered layers");
});

async function importDmsLayer({ page, api, out, pass }, open, commit) {
  await open("dms.csv", 'entity,time,latitude_dms,longitude_dms\nDMS sample,2026-10-31T12:00:00Z,40°44′54″N,73°59′6″W\n');
  assert.equal(await page.locator("#import-crs").inputValue(), "dms");
  for (const key of ["lat", "lon"]) {
    await page.waitForFunction(key => document.querySelector(`[data-field="${key}"]`)?.dataset.state === "valid", key);
  }
  await commit();
  assert.equal((await api("snapshot")).count, 1);
  pass("DMS CSV detection, field feedback, full validation and import");
  await page.locator("#settings").click();
  await page.locator("#pref-coordinates").selectOption("dms");
  await page.locator("#save-preferences").click();
  await page.locator(".preferences-dialog").waitFor({ state: "detached" });
  assert.equal((await api("preferences")).coordinates,"dms");
  await page.click('[data-view="map"]');
  await page.waitForFunction(() => window.__chronoscope.view.mode === "map" && !window.__chronoscope.busy);
  const canvas = page.locator("#scene canvas").first();
  await canvas.focus();
  await page.keyboard.press("f");
  await page.waitForTimeout(600);
  const event = await page.evaluate(async () => {
    const v=window.__chronoscope.view, r=v.viewer.canvas.getBoundingClientRect();
    for (const p of v.points) {
      const pixel=v.project(v.pos(p));
      if (pixel && (await v.pickId(pixel.x,pixel.y))?.kind === "event") return {x:r.left+pixel.x,y:r.top+pixel.y};
    }
  });
  assert(event);
  await page.mouse.click(event.x,event.y,{button:"right"});
  await page.waitForFunction(() => document.querySelector("#inspector-content")?.textContent.includes("40°44′54.000″N"));
  assert.match(await page.locator("#inspector-content").innerText(),/73°59′06.000″W/);
  await page.screenshot({path:path.join(out,"dms-properties.png")});
  pass("DMS preference and event properties use hemisphere-formatted DMS");
  const ground=await page.evaluate(async () => {
    const v=window.__chronoscope.view,r=v.viewer.canvas.getBoundingClientRect();
    for(let y=40;y<r.height-40;y+=40) for(let x=40;x<r.width-40;x+=40)
      if(!(await v.pickId(x,y)) && v.groundAt({x,y})) return {x:r.left+x,y:r.top+y};
  });
  assert(ground);
  await page.mouse.click(ground.x,ground.y,{button:"right"});
  await page.locator(".radius-location summary").click();
  await page.waitForFunction(() => document.querySelector("#radius-coordinates")?.textContent.includes("DMS"));
  assert.match(await page.locator("#radius-coordinates").innerText(),/°\d{2}′\d{2}\.\d{3}″[NS]/);
  await page.screenshot({path:path.join(out,"dms-radius-dialog.png")});
  await page.keyboard.press("Escape");
  await page.locator("#settings").click();
  assert.equal(await page.locator("#pref-coordinates").inputValue(),"dms");
  pass("Radius dialog shows DMS alongside other formats; saved preference survives reopening");
  await page.keyboard.press("Escape");
  await page.locator(".preferences-dialog").waitFor({ state: "detached" });
}
