import type { SpaceTimeView } from "./view";

/** Carry the scene's diffuse colour into the glass outside the camera viewport.
 * Copy inside the frame event while the non-preserved WebGL buffer is valid. */
export function installSceneBackdrop(app: HTMLElement, workspace: HTMLElement, view: SpaceTimeView) {
  const surface = document.createElement("canvas");
  surface.className = "scene-backdrop";
  surface.setAttribute("aria-hidden", "true");
  surface.width = 96;
  surface.height = 64;
  const ctx = surface.getContext("2d");
  if (!ctx) return;
  app.prepend(surface);
  const solid = matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)");
  let last = -Infinity;
  const draw = () => {
    const now = performance.now();
    if (now - last < 320 || workspace.inert || document.hidden || solid.matches) return;
    last = now;
    const source = view.viewer.canvas;
    if (source.width && source.height) ctx.drawImage(source, 0, 0, surface.width, surface.height);
  };
  view.controls.addEventListener("frame", draw);
  view.requestRender();
  return () => {
    view.controls.removeEventListener("frame", draw);
    surface.remove();
  };
}
