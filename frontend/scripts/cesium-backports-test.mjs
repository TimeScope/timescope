import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import {
  Cartesian3,
  Ellipsoid,
  GeographicProjection,
  Ray,
  SceneMode,
} from "cesium";
import {
  cesiumBackports,
  patchCesiumSource,
} from "./patches/cesium-backports.mjs";

async function loadBackport(pr) {
  const file = new URL(
    `../node_modules/@cesium/engine/${cesiumBackports[pr].path}`,
    import.meta.url,
  );
  const source = patchCesiumSource(pr, fs.readFileSync(file, "utf8")).replace(
    /from "([^"]+)"/g,
    (_, specifier) =>
      "from " +
      JSON.stringify(
        specifier.startsWith(".")
          ? new URL(specifier, file).href
          : import.meta.resolve(specifier),
      ),
  );
  return (
    await import(
      "data:text/javascript;base64," + Buffer.from(source).toString("base64")
    )
  ).default;
}

test("imagery misses skip the model ray in planar modes and preserve the 3D fallback", async () => {
  const ImageryLayerCollection = await loadBackport(13943);
  const imagery = new ImageryLayerCollection();
  const ray = new Ray(new Cartesian3(0, 0, 1), Cartesian3.UNIT_X);
  const globe = { pick: () => undefined };
  for (const mode of [SceneMode.SCENE2D, SceneMode.COLUMBUS_VIEW]) {
    assert.equal(
      imagery.pickImageryLayerFeatures(ray, {
        mode,
        globe,
        pickFromRay: () => assert.fail("Planar miss called the 3D fallback"),
      }),
      undefined,
    );
  }
  let fallbackCalls = 0;
  assert.equal(
    imagery.pickImageryLayerFeatures(ray, {
      mode: SceneMode.SCENE3D,
      globe,
      pickFromRay: (actual) => {
        assert.equal(actual, ray);
        fallbackCalls++;
      },
    }),
    undefined,
  );
  assert.equal(fallbackCalls, 1);
});

test("sparse point uploads batch ordered ranges and keep the bulk threshold", async () => {
  const PointPrimitiveCollection = await loadBackport(13948);
  function uploads(indices) {
    const points = new PointPrimitiveCollection();
    for (let i = 0; i < 100; i++) points.add();
    points._createVertexArray = false;
    points._mode = SceneMode.SCENE3D;
    points._pointPrimitivesToUpdate = indices.map((i) => points.get(i));
    points._pointPrimitivesToUpdateIndex = indices.length;
    points._pointPrimitivesToUpdate.forEach((point) => {
      point._dirty = true;
    });
    const calls = [];
    // Capture ranges at the GPU buffer boundary. The engine still decides
    // how to group updates and clears the modified points.
    points._vaf = {
      writers: [],
      subCommit: (offset, count) => calls.push([offset, count]),
      endSubCommits: () => calls.push("end"),
      commit: () => calls.push("bulk"),
    };
    points.update({ mode: SceneMode.SCENE3D, passes: { pick: true } });
    assert.equal(points._pointPrimitivesToUpdateIndex, 0);
    assert(indices.every((i) => !points.get(i)._dirty));
    return calls;
  }
  assert.deepEqual(uploads([0, 1, 2, 7, 8, 4, 99]), [
    [0, 3],
    [7, 2],
    [4, 1],
    [99, 1],
    "end",
  ]);
  assert.deepEqual(uploads(Array.from({ length: 10 }, (_, i) => i)), [
    [0, 10],
    "end",
  ]);
  assert.deepEqual(uploads(Array.from({ length: 11 }, (_, i) => i)), ["bulk"]);
});

test("reading camera angles leaves the stationary pose intact without a stabilizer", async () => {
  const Camera = await loadBackport(13982);
  const camera = new Camera({
    drawingBufferWidth: 1306,
    drawingBufferHeight: 909,
    mapProjection: new GeographicProjection(),
    ellipsoid: Ellipsoid.WGS84,
  });
  camera.setView({
    destination: Cartesian3.fromDegrees(-75, 30, 1_000_000),
    orientation: { heading: 0.3, pitch: -0.7, roll: 0.15 },
  });
  function pose() {
    return [camera.position, camera.direction, camera.up, camera.right].flatMap(
      ({ x, y, z }) => [x, y, z],
    );
  }
  const initial = pose();
  const angles = () => [camera.heading, camera.pitch, camera.roll];
  const expected = angles();
  assert(expected.every(Number.isFinite));
  for (let i = 0; i < 600; i++) assert.deepEqual(angles(), expected);
  assert.deepEqual(pose(), initial);
  camera.lookRight(0.1);
  assert.notDeepEqual(angles(), expected);
});
