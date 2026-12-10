import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { PNG } from "pngjs";
import { withLocalApp } from "./local-browser.mjs";

await withLocalApp(
  "wmts-native",
  async ({ page, api, pass, out }) => {
    const fixture = createServer((req, res) => {
      const pathname = new URL(req.url, "http://localhost").pathname;
      if (pathname === "/caps") {
        res.setHeader("Content-Type", "application/xml");
        res.end(`<Capabilities><ServiceIdentification><Title>Local WMTS</Title></ServiceIdentification><Contents>
        <Layer><Identifier>fixture</Identifier><Title>Fixture</Title><Format>image/png</Format><Style isDefault="true"><Identifier>default</Identifier></Style>
        <TileMatrixSetLink><TileMatrixSet>grid</TileMatrixSet></TileMatrixSetLink>
        <ResourceURL format="image/png" resourceType="tile" template="http://127.0.0.1:${fixture.address().port}/tiles/{TileRow}/{TileCol}"/>
        </Layer><TileMatrixSet><Identifier>grid</Identifier><SupportedCRS>EPSG:3857</SupportedCRS>
        <TileMatrix><Identifier>fine</Identifier><ScaleDenominator>${559082264.0287178 / 8}</ScaleDenominator>
        <TopLeftCorner>-20037508.342789244 20037508.342789244</TopLeftCorner>
        <TileWidth>256</TileWidth><TileHeight>256</TileHeight><MatrixWidth>8</MatrixWidth><MatrixHeight>8</MatrixHeight>
        </TileMatrix></TileMatrixSet></Contents></Capabilities>`);
        return;
      }
      const tile = pathname.match(/^\/tiles\/(\d+)\/(\d+)$/);
      if (!tile) {
        res.writeHead(404).end();
        return;
      }
      const image = new PNG({ width: 256, height: 256 });
      for (let i = 0; i < image.data.length; i += 4) {
        image.data[i] = 40 + 25 * Number(tile[1]);
        image.data[i + 1] = 50 + 25 * Number(tile[2]);
        image.data[i + 2] = 90;
        image.data[i + 3] = 255;
      }
      res.setHeader("Content-Type", "image/png");
      res.end(PNG.sync.write(image));
    });
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    try {
      const map = {
        id: "native-fixture",
        name: "Native fixture",
        server_name: "Local fixture",
        config: {
          url: `http://127.0.0.1:${fixture.address().port}/caps`,
          layer: "fixture",
          matrix_set: "grid",
          style: "default",
          format: "image/png",
          time: "",
          enabled: true,
          level: 0,
          native_tiles: false,
        },
        opacity: 0.75,
        min_zoom: 0,
        max_zoom: 30,
      };
      await api("wmts_access", { settings: { offline: false } });
      await page.evaluate(async () => {
        const c = window.__chronoscope;
        await c.ready;
        await c.restoreScene({ mode: "map", bounds: [-170, -80, 170, 80] });
        await c.sceneIdle();
        c.view.onViewportChange = () => {};
      });
      const status = () =>
        page.evaluate(() => window.__chronoscope.view.resources.status);
      const setLayers = (...layers) =>
        api("preferences", { preferences: { map_layers: layers } });
      const load = (bounds = [-170, -80, 170, 80]) =>
        page.evaluate(async (bounds) => {
          const c = window.__chronoscope;
          await c.refresh(false, false);
          const start = performance.now();
          await c.loadRasters(bounds);
          return Math.round(performance.now() - start);
        }, bounds);
      await setLayers(map);
      await load();
      const canvasMs = await load();
      assert.equal(
        (await status()).tileCount,
        1,
        JSON.stringify(
          await page.evaluate(() => {
            const c = window.__chronoscope;
            return {
              zoom: c.currentMapZoom(),
              preferences: c.preferences.map_layers,
              status: c.statusMessage,
            };
          }),
        ),
      );
      assert.equal((await status()).nativeWmtsTiles, 0);
      map.config.native_tiles = true;
      await setLayers(map);
      await page.evaluate(() => {
        const view = window.__chronoscope.view;
        const setRasters = view.setRasters;
        const installed = [];
        window.__nativeWmtsInstalls = installed;
        view.setRasters = async function (data, accept) {
          const accepted = await setRasters.call(this, data, accept);
          if (accepted && data.nativeWmts) installed.push(data.tiles.length);
          return accepted;
        };
      });
      const nativeMs = await load();
      const installs = await page.evaluate(() => window.__nativeWmtsInstalls);
      assert.ok(installs[0] > 0 && installs[0] < 64, JSON.stringify(installs));
      assert.equal(installs.at(-1), 64);
      await page.waitForFunction(() => {
        const s = window.__chronoscope.view.resources.status;
        return s.nativeWmtsTiles === 64 && s.imageryRequestedTiles > 0;
      });
      const pixel = await page.evaluate(async () => {
        const { provider, layer } =
          window.__chronoscope.view.resources.rasterLayers.at(-1);
        const image = await provider.requestImage(3, 2, 3);
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        return [layer.alpha, ...context.getImageData(0, 0, 1, 1).data];
      });
      assert.deepEqual(pixel, [0.75, 90, 125, 90, 255]);
      pass(
        "Native Cesium tiles preserve WMTS pixel values and configured opacity",
      );

      const viewport = [-85, 4, -50, 30];
      await load(viewport);
      assert.equal((await status()).nativeWmtsTiles, 1);
      await setLayers(map, { ...map, id: "second" });
      await load(viewport);
      assert.equal((await status()).nativeWmtsTiles, 0);
      assert.equal((await status()).tileCount, 1);
      pass(
        "Viewport changes use the required tiles and two layers fall back to composition",
      );

      await setLayers(map);
      await load();
      const workspace = path.join(out, "native-wmts.timescope");
      await api("save", { path: workspace });
      const cache = path.join(
        process.env.CHRONOSCOPE_QA_DATA_DIR,
        "wmts-cache",
      );
      const expired = new Date(Date.now() - 32 * 86400000);
      for (const name of fs.readdirSync(cache))
        fs.utimesSync(path.join(cache, name), expired, expired);
      await new Promise((resolve) => fixture.close(resolve));
      await api("open", { path: workspace });
      assert.equal(
        (await api("wmts_capabilities", { url: map.config.url })).title,
        "Local WMTS",
      );
      await load();
      assert.equal((await api("wmts_access")).settings.offline, false);
      assert.equal((await status()).nativeWmtsTiles, 64);
      pass({
        name: "Saved native WMTS layer reopens from expired tiles during an outage",
        evidence: { canvasMs, nativeMs },
      });
    } finally {
      if (fixture.listening)
        await new Promise((resolve) => fixture.close(resolve));
    }
  },
  { demo: true },
);
