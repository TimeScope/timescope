import { defineConfig } from "vite";

// The pilot imports a prebundled renderer. Apply the same guarded
// substitution to its embedded copy of Knockout.
const cesiumBundle = /[/\\]Build[/\\]Cesium[/\\]index\.js$/;
const knockoutPath =
  /[/\\]@cesium[/\\]widgets[/\\]Source[/\\]ThirdParty[/\\]knockout-3\.5\.1\.js$/;
function cspSafeKnockout(code: string) {
  // The pinned UMD bundle discovers its global using eval under strict ESM.
  // globalThis supplies the same object without weakening the desktop CSP.
  const original = 'this||(0,eval)("this")';
  if (code.split(original).length !== 2)
    throw new Error(
      "Review Cesium Knockout CSP compatibility after dependency update",
    );
  return code.replace(original, "globalThis");
}
const knockoutCspPlugin = {
  name: "cesium-knockout-csp-global",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!knockoutPath.test(id) && !cesiumBundle.test(id)) return;
    return { code: cspSafeKnockout(code), map: null };
  },
};

export default defineConfig({
  base: "./",
  plugins: [knockoutCspPlugin],
  optimizeDeps: {
    rolldownOptions: {
      plugins: [knockoutCspPlugin],
    },
  },
  define: {
    CESIUM_BASE_URL: JSON.stringify("./cesium/"),
    // The comparison build enables the lazy GPU module in webgpu-pilot.mjs.
    __TIMESCOPE_WEBGPU__: "false",
  },
  build: {
    // Keep the previous browser targets for older system WebViews.
    target: ["es2020", "edge88", "firefox78", "chrome87", "safari14"],
    rolldownOptions: {
      input: { main: "index.html", si: "si.html", tables: "tables.html" },
      output: {
        codeSplitting: {
          groups: [
            {
              name: "cesium",
              test: /[/\\]node_modules[/\\](?:@cesium|cesium)[/\\]/,
              entriesAware: true,
            },
          ],
        },
      },
    },
  },
});
