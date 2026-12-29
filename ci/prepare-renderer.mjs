// Run in the disposable renderer checkout before installing renderer-lock.json.
import { readFileSync, writeFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
if (pkg.name !== "cesium" || pkg.version !== "1.148.1") {
  throw new Error("Review the renderer build dependencies for this revision");
}

// The offline package uses gulp prepare and pack-webgpu, never lint or refactoring.
for (const name of ["eslint-plugin-html", "lebab", "markdownlint-cli"]) {
  delete pkg.devDependencies[name];
}

// JSDoc 4 drops TaffyDB. tsd-jsdoc still declares a JSDoc 3 peer.
pkg.devDependencies.jsdoc = "4.0.5";
pkg.overrides["tsd-jsdoc"] = { jsdoc: pkg.devDependencies.jsdoc };
// Only these two build tools require the affected semver 7.7 line.
for (const name of ["@microsoft/api-extractor", "@rushstack/node-core-library"]) {
  pkg.overrides[name] = { semver: "7.8.6" };
}

writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
