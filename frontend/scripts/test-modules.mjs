// Load the actual production modules in Node tests, without a separate test build.
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
// Source-level tests still use the JavaScript compiler API from TypeScript 5.
import ts from "typescript-js";

const sourceFile = (name) => new URL(`../src/${name}.ts`, import.meta.url);
const javascriptUrl = (source) =>
  "data:text/javascript;base64," + Buffer.from(source).toString("base64");

export const deferred = () => Promise.withResolvers();

export function readSource(name) {
  return fs.readFileSync(sourceFile(name), "utf8");
}

export function parseSource(name) {
  return ts.createSourceFile(`${name}.ts`, readSource(name), ts.ScriptTarget.Latest, true);
}

export function requireNode(root, predicate) {
  function visit(node) {
    return predicate(node) ? node : ts.forEachChild(node, visit);
  }
  const result = visit(root);
  assert(result, `Expected source node in ${root.getSourceFile().fileName}`);
  return result;
}

export function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
}

export function moduleUrl(name, rewrite = (code) => code) {
  const code = transpile(readSource(name));
  return javascriptUrl(rewrite(code));
}

export const loadModule = (name, rewrite) => import(moduleUrl(name, rewrite));

// Use esbuild only when the test also needs real dependencies or a controlled bridge.
export async function bundleModule(name, options = {}) {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(sourceFile(name))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    ...options,
  });
  return import(javascriptUrl(outputFiles[0].text));
}
