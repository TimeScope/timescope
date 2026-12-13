// Keep previews separate unless the desktop build explicitly requests dist.
import fs from "node:fs";
import path from "node:path";
import { build, normalizePath } from "vite";
import ts from "typescript-js";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const only = args.includes("--only");
const desktop = args.includes("--dist");
if (desktop && only) throw Error("The installer requires the dual renderer");
const port = path.resolve(
  args.find((value) => value !== "--only" && value !== "--dist") ??
    path.join(root, "node_modules/@dev1837457/cesium-renderer-webgpu"),
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(port, "package.json"), "utf8"),
);
const app = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
if ((manifest.cesiumVersion ?? manifest.version) !== app.dependencies.cesium) {
  throw Error("Use a WebGPU build matching the pinned CesiumJS version");
}
const bundle = path.join(port, "Build/Cesium");
const entry = normalizePath(path.join(bundle, "index.js"));
fs.accessSync(entry);
const source = normalizePath(path.join(root, "src")) + "/";
const names = new Set();
for (const file of fs
  .readdirSync(source, { recursive: true })
  .filter((f) => f.endsWith(".ts"))) {
  const tree = ts.createSourceFile(
    file,
    fs.readFileSync(path.join(source, file), "utf8"),
    ts.ScriptTarget.Latest,
  );
  for (const node of tree.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      node.moduleSpecifier.text !== "cesium" ||
      node.importClause?.isTypeOnly
    )
      continue;
    if (
      !ts.isNamedImports(node.importClause.namedBindings) ||
      node.importClause.name
    ) {
      throw Error(
        "The comparison build expects named Cesium imports in " + file,
      );
    }
    for (const spec of node.importClause.namedBindings.elements) {
      if (!spec.isTypeOnly) names.add((spec.propertyName ?? spec.name).text);
    }
  }
}
// Select before importing application classes. A viewer, its primitives and
// resources must come from the same Cesium module, even after device loss.
const onFailure = only
  ? `const target = document.getElementById("app") ?? document.body;
     target.textContent = "TimeScope requires WebGPU in this build. Check the browser and device, then reload.";
     target.setAttribute("role", "alert");
     throw err;`
  : 'webGPUUnavailable(); console.warn("WebGPU unavailable, starting WebGL2", err);';
const select = `
${only ? "" : `import { requestWebGPU, webGPUUnavailable } from ${JSON.stringify(source + "renderer-choice.ts")};`}
async function select() {
  ${only ? "" : 'if (requestWebGPU()) {'}

    try {
      if (!navigator.gpu) throw Error("WebGPU API unavailable");
      const port = await import(${JSON.stringify(entry)});
      if (!("pointSize" in port.Primitive.prototype)) {
        throw Error("Rebuild the Cesium WebGPU package with point sprite support");
      }
      port.buildModuleUrl.setBaseUrl("./cesium-webgpu/");
      let first = await port.Context.requestDeviceOptions();
      class PilotViewer extends port.Viewer {
        static async prepareDevice() {
          const contextOptions = first ?? await port.Context.requestDeviceOptions();
          first = undefined;
          return {
            create: (host, options) => new port.Viewer(host, {...options, contextOptions}),
            cancel: () => contextOptions.device.destroy()
          };
        }
        static graphics(viewer) {
          const info = viewer.scene.context.device.adapterInfo;
          if (!info) return {};
          return {
            vendor: info.vendor,
            renderer: [info.architecture, info.description, info.isFallbackAdapter ? "software rasterizer" : ""].filter(Boolean).join(" ")
          };
        }
      }
      return {...port, Viewer: PilotViewer};
    } catch (err) {
      ${onFailure}
    }
  ${only ? "" : '} return import("cesium");'}
}
export const { ${[...names].join(",")} } = await select();
`;
const id = "\0timescope-cesium-pilot";
const stylesId = "\0timescope-cesium-appearances";
const gpuStyles = source + "cesium-appearances-webgpu.ts";
const styles = `
import { Viewer } from "cesium";
const shaders = Viewer.prepareDevice
  ? await import(${JSON.stringify(gpuStyles)})
  : await import(${JSON.stringify(source + "cesium-appearances.ts")});
export const { flatLineVertexShader, timedAppearance, timedPolyline } = shaders;
`;
const outDir = path.join(
  root,
  desktop ? "dist" : only ? "dist-webgpu-only" : "dist-webgpu",
);
await build({
  root,
  define: { __TIMESCOPE_WEBGPU__: "true" },
  plugins: [
    {
      name: "timescope-webgpu-pilot",
      enforce: "pre",
      config(config) {
        config.build.target = "esnext";
      },
      resolveId(spec, importer) {
        if (
          spec === "cesium" &&
          (importer === stylesId || importer?.startsWith(source))
        )
          return id;
        if (spec === "./cesium-appearances" && importer?.startsWith(source))
          return only ? gpuStyles : stylesId;
        if (only && spec === "cesium/Build/Cesium/Widgets/widgets.css")
          return normalizePath(path.join(bundle, "Widgets/widgets.css"));
      },
      generateBundle(_, output) {
        if (!only) return;
        // A transitive import could silently reintroduce a second Cesium.
        // Package metadata is shared, but its WebGL implementation is not.
        for (const chunk of Object.values(output)) {
          if (chunk.type !== "chunk") continue;
          for (const module of Object.keys(chunk.modules)) {
            const file = normalizePath(module);
            if (
              file === source + "cesium-appearances.ts" ||
              /\/node_modules\/(?:@cesium|cesium)\/.*\.[cm]?js(?:\?|$)/.test(
                file,
              )
            ) {
              this.error(
                "Unexpected WebGL dependency in WebGPU-only build: " + file,
              );
            }
          }
        }
      },
      load(file) {
        if (file === id) return select;
        if (file === stylesId) return styles;
      },
    },
  ],
  build: { outDir, copyPublicDir: !only },
});
if (only) {
  for (const name of fs.readdirSync(path.join(root, "public"))) {
    if (name === "cesium") continue;
    fs.cpSync(path.join(root, "public", name), path.join(outDir, name), {
      recursive: true,
    });
  }
}
const dest = path.join(outDir, "cesium-webgpu");
for (const name of ["Assets", "ThirdParty", "Widgets", "Workers"]) {
  fs.cpSync(path.join(bundle, name), path.join(dest, name), {
    recursive: true,
  });
}
for (const name of ["LICENSE.md", "ThirdParty.json"]) {
  fs.copyFileSync(path.join(port, name), path.join(dest, name));
}
