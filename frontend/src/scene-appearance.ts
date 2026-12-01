import { Color, type Globe, type Scene } from "cesium";

export const lightEventOutline = Color.fromBytes(24, 32, 40, 204);
const darkEventOutline = Color.BLACK.withAlpha(0.8);
export function eventCircleOutline(theme: string) {
  return theme === "light" ? lightEventOutline : darkEventOutline;
}

type AppearanceTarget = Pick<Scene, "backgroundColor"> & {
  globe: Pick<Globe, "baseColor">;
};
/** Only colors are reachable here; camera and map providers are not inputs. */
export function applySceneAppearance(scene: AppearanceTarget, theme: string, referenceVisible = true) {
  scene.backgroundColor = Color.fromCssColorString(
    theme === "light" ? "#e5e9ef" : "#0e1420",
  );
  scene.globe.baseColor = referenceVisible ? Color.fromCssColorString(
    theme === "light" ? "#c9d2df" : "#2f3c50",
  ) : Color.TRANSPARENT;
}
