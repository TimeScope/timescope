// The dual build initializes this module before it loads either Cesium tree.
// Single-renderer builds leave it unset and expose no switch.
type Renderer = "webgl" | "webgpu";
const key = "timescope.renderer";
let choice: { active: Renderer; unavailable: boolean } | undefined;

export function requestWebGPU() {
  const override = new URL(location.href).searchParams.get("renderer");
  let requested = override === "webgpu";
  if (override === null) {
    try {
      requested = localStorage.getItem(key) === "webgpu";
    } catch {
      // Private storage may be disabled. A URL can still select the renderer.
    }
  }
  choice = { active: requested ? "webgpu" : "webgl", unavailable: false };
  return requested;
}

export function webGPUUnavailable() {
  choice = { active: "webgl", unavailable: true };
  try {
    localStorage.removeItem(key);
  } catch {
    // There is no preference to reset in a storage-restricted WebView.
  }
}

export function installRendererSwitch(
  notifications: HTMLElement,
  prepare: () => Promise<void>,
  report: (message: string) => void,
) {
  if (!choice) return;
  const gpu = choice.active === "webgpu";
  const target = gpu ? "webgl" : "webgpu";
  const button = document.createElement("button");
  button.type = "button";
  button.id = "renderer-toggle";
  button.setAttribute("role", "switch");
  button.setAttribute("aria-label", "Use WebGPU");
  button.setAttribute("aria-checked", String(gpu));
  button.title = gpu
    ? "WebGPU active. Switch to WebGL2 and reload the view"
    : "WebGL2 active. Try experimental WebGPU and reload the view";
  button.innerHTML = '<span>WebGL</span><span>WebGPU</span>';
  notifications.before(button);
  if (choice.unavailable) report("WebGPU couldn’t start on this device. TimeScope is using WebGL2.");
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      await prepare();
      const url = new URL(location.href);
      url.searchParams.delete("renderer");
      try {
        if (gpu) localStorage.removeItem(key);
        else localStorage.setItem(key, target);
      } catch {
        url.searchParams.set("renderer", target);
      }
      // Keep the native workspace process and session token. Reload every
      // Cesium class together, including the viewer and shader definitions.
      history.replaceState(history.state, "", url);
      location.reload();
    } catch (error) {
      button.disabled = false;
      report(String(error));
    }
  });
}
