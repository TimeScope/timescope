import { Color, type Globe, type Scene } from "cesium";

export interface EventCircleOutline {
  color: Color;
  width: number;
}

const lightEventOutline = { color: Color.fromBytes(24, 32, 40, 204), width: 1 };
const darkEventOutline = { ...lightEventOutline, color: Color.fromBytes(24, 32, 40, 255) };
export function eventCircleOutline(theme: string): EventCircleOutline {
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
