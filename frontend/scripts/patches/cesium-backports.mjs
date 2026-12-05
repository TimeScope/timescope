import fs from "node:fs";
import path from "node:path";
import { terrainPickerSha256 } from "./terrain-picker.mjs";

export const cesiumBackports = JSON.parse(
  fs.readFileSync(new URL("./cesium-backports.json", import.meta.url), "utf8"),
);

export function patchCesiumSource(pr, source) {
  const { originalSha256, patchedSha256 } = cesiumBackports[pr];
  const hash = terrainPickerSha256(source);
  if (hash === patchedSha256) return source;
  if (hash !== originalSha256)
    throw Error(`Unreviewed Cesium source for PR #${pr}: ${hash}`);

  const diff = fs
    .readFileSync(new URL(`./cesium-${pr}.patch`, import.meta.url), "utf8")
    .replace(/\r\n/g, "\n");
  const hunks = diff.split(/^@@ [^\n]+\n/gm).slice(1);
  let cursor = 0;
  for (const hunk of hunks) {
    const lines = hunk.split("\n").slice(0, -1);
    const before =
      lines
        .filter((line) => line.startsWith(" ") || line.startsWith("-"))
        .map((line) => line.slice(1))
        .join("\n") + "\n";
    const after =
      lines
        .filter((line) => line.startsWith(" ") || line.startsWith("+"))
        .map((line) => line.slice(1))
        .join("\n") + "\n";
    const index = source.indexOf(before, cursor);
    if (index === -1) throw Error(`Cesium patch context changed for PR #${pr}`);
    source =
      source.slice(0, index) + after + source.slice(index + before.length);
    cursor = index + after.length;
  }
  source = `// Modified by TimeScope: CesiumJS PR #${pr}.\n` + source;
  if (terrainPickerSha256(source) !== patchedSha256)
    throw Error(`Cesium patched checksum changed for PR #${pr}`);
  return source;
}

export function applyCesiumBackports(frontendRoot) {
  const modules = path.join(frontendRoot, "node_modules");
  const engine = path.join(modules, "@cesium/engine");
  const pending = [];
  for (const [pr, { path: file }] of Object.entries(cesiumBackports)) {
    const target = path.join(engine, file);
    const original = fs.readFileSync(target, "utf8");
    const patched = patchCesiumSource(pr, original);
    if (patched !== original) pending.push([target, patched]);
  }
  if (pending.length)
    fs.rmSync(path.join(modules, ".vite"), { recursive: true, force: true });
  for (const [target, content] of pending) fs.writeFileSync(target, content);
}
