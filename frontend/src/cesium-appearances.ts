import {
  Cartesian4,
  Material,
  MaterialAppearance,
  PolylineMaterialAppearance,
} from "cesium";
import type { EventCircleOutline } from "./scene-appearance";

// Uniform material color keeps fade updates independent of the number of stems.
// Flat shading needs no per-vertex normal; supply a constant for the material API.
export const flatLineVertexShader = `
in vec3 position3DHigh;
in vec3 position3DLow;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
void main() {
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = vec3(0.0, 0.0, 1.0);
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

// The build selects an entire Cesium implementation and its matching
// appearance factories before constructing any scene or primitive.
export interface TimedStyle {
  isPoint: boolean;
  selection: boolean;
  outline?: EventCircleOutline;
  fillDiameter: number;
  diameter: number;
  window: Cartesian4;
  lineCandidates?: Cartesian4;
}

const timeWindowShader = `
uniform vec4 residentWindow;
float timeDifference(vec2 time, vec2 bound) {
  return (time.x - bound.x) + (time.y - bound.y);
}`;

const vertexShader = `
in vec3 position3DHigh;
in vec3 position3DLow;
in float batchId;
#ifdef RESIDENT_POINTS
in vec2 sampleTimes;
#else
in vec4 sampleTimes;
out vec2 v_sampleTime;
#endif
in vec4 sampleColor;
${timeWindowShader}
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_sampleColor;
void main() {
#ifdef RESIDENT_POINTS
  bool hidden = timeDifference(sampleTimes, residentWindow.xy) < 0.0 ||
                timeDifference(sampleTimes, residentWindow.zw) > 0.0;
#else
  // Reject an entire segment only when both ends are outside on the same
  // side. Leave room for float interpolation at the window boundary.
  const float padding = 1.0e-7;
  bool hidden =
    (timeDifference(sampleTimes.xy, residentWindow.xy) < -padding &&
     timeDifference(sampleTimes.zw, residentWindow.xy) < -padding) ||
    (timeDifference(sampleTimes.xy, residentWindow.zw) > padding &&
     timeDifference(sampleTimes.zw, residentWindow.zw) > padding);
  v_sampleTime = sampleTimes.xy;
#endif
  if (hidden) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 1.0;
    return;
  }
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = vec3(0.0, 0.0, 1.0);
  v_sampleColor = sampleColor;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
  gl_PointSize = 7.0 * czm_pixelRatio;
}`;

export function timedAppearance({
  isPoint,
  selection,
  outline,
  fillDiameter,
  diameter,
  window,
}: TimedStyle) {
  let pointStyle = "";
  if (selection) {
    pointStyle =
      "float radius = length(gl_PointCoord - vec2(0.5)); if (radius > 0.5 || radius < 0.35) discard;";
  } else if (outline) {
    pointStyle = `
        float radius = length(gl_PointCoord - vec2(0.5));
        float edge = 0.5 * fwidth(radius);
        float rim = smoothstep(innerRadius - edge, innerRadius + edge, radius);
        m.diffuse = mix(m.diffuse, outlineColor.rgb, rim);
        m.alpha = mix(m.alpha, outlineColor.a, rim) *
                  (1.0 - smoothstep(0.5 - edge, 0.5 + edge, radius));`;
  } else if (isPoint) {
    pointStyle = `
        float radius = length(gl_PointCoord - vec2(0.5));
        if (radius > 0.5) discard;
        m.alpha *= 1.0 - smoothstep(0.2, 0.5, radius);`;
  }
  const material = new Material({
    fabric: {
      type: selection
        ? "ResidentSelectionRing"
        : isPoint
          ? outline
            ? "ResidentOutlinedPoints"
            : "ResidentPreviewPoints"
          : "ResidentPreviewTracks",
      ...(outline && {
        uniforms: {
          outlineColor: outline.color,
          innerRadius: (0.5 * fillDiameter) / diameter,
        },
      }),
      source: `in vec4 v_sampleColor;
      ${isPoint ? "" : `${timeWindowShader}\nin vec2 v_sampleTime;`}
      czm_material czm_getMaterial(czm_materialInput materialInput) {
        ${
          isPoint
            ? ""
            : `if (timeDifference(v_sampleTime, residentWindow.xy) < 0.0 ||
                              timeDifference(v_sampleTime, residentWindow.zw) > 0.0) discard;`
        }
        czm_material m = czm_getDefaultMaterial(materialInput);
        m.diffuse = v_sampleColor.rgb;
        m.alpha = v_sampleColor.a;
        ${pointStyle}
        return m;
      }`,
    },
  });
  const vertexShaderSource =
    (isPoint ? "#define RESIDENT_POINTS\n" : "") +
    vertexShader.replace(
      "7.0 * czm_pixelRatio",
      `${diameter.toFixed(5)} * czm_pixelRatio`,
    );
  const appearance = Object.assign(
    new MaterialAppearance({
      material,
      flat: true,
      translucent: true,
      materialSupport: MaterialAppearance.MaterialSupport.BASIC,
      vertexShaderSource,
    }),
    { uniforms: { residentWindow: window } },
  );
  return {
    material,
    appearance,
    timeAttribute: "sampleTimes",
    colorAttribute: "sampleColor",
    timeComponents: isPoint ? 2 : 4,
    primitiveOptions: {},
  };
}

export function timedPolyline(staged: boolean) {
  const material = new Material({
    fabric: {
      type: "ResidentBatchedPolylineV2",
      uniforms: {
        windowStart: staged ? 1 : 0,
        windowStartLow: 0,
        windowEnd: staged ? -1 : 1,
        windowEndLow: 0,
      },
      source: `
      in vec4 v_residentColor;
      in float v_residentTimeLow;
      czm_material czm_getMaterial(czm_materialInput materialInput) {
        if((materialInput.st.s-windowStart)+(v_residentTimeLow-windowStartLow)<0.0 || (materialInput.st.s-windowEnd)+(v_residentTimeLow-windowEndLow)>0.0 || v_residentColor.a<0.001) discard;
        czm_material m=czm_getDefaultMaterial(materialInput);
        m.diffuse=v_residentColor.rgb; m.alpha=v_residentColor.a; return m;
      }`,
    },
  });
  const standard = new PolylineMaterialAppearance({
    material: material,
  });
  const vertexShaderSource = standard.vertexShaderSource.replace(
    /void main\s*\(\s*\)\s*\{/,
    "in vec4 color;\nout vec4 v_residentColor;\nout float v_residentTimeLow;\nvoid main(){v_residentColor=color;v_residentTimeLow=st.t;",
  );
  return {
    material,
    appearance: new PolylineMaterialAppearance({
      material,
      vertexShaderSource,
    }),
    setWindow(start: number[], end: number[]) {
      [material.uniforms.windowStart, material.uniforms.windowStartLow] = start;
      [material.uniforms.windowEnd, material.uniforms.windowEndLow] = end;
    },
  };
}
