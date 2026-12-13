import {
  Appearance,
  Cartesian4,
  Color,
  Material,
  MaterialAppearance,
  PolylineMaterialAppearance,
} from "cesium";
import type { TimedStyle } from "./cesium-appearances";

// Native line geometry already has the port's flat WGSL shader.
export const flatLineVertexShader = undefined;

// Projected geometry retains Cesium's normalized vertex color and st. The
// latter stores high/low time, including across interpolated line segments.
const timeWindow = `
fn inWindow(t: vec2f) -> bool {
  let w = appearanceUniforms.residentWindow;
  return (t.x - w.x) + (t.y - w.y) >= 0.0 &&
         (t.x - w.z) + (t.y - w.w) <= 0.0;
}`;

const pointVertex = `
${timeWindow}
fn vertexMain(input: PrimitiveVertexInput) -> vec3f { return input.position; }
fn pointVisible(input: PrimitiveVertexInput) -> bool { return inWindow(input.uv); }
`;

const lineFragment = `
${timeWindow}
fn fragmentMain(input: PrimitiveFragmentInput) -> vec4f {
  if (!inWindow(input.uv) || input.color.a < 0.001) { discard; }
  return input.color;
}`;

function points({ selection, outline }: TimedStyle) {
  const shade = selection
    ? `if (r > 0.5 || r < 0.35) { discard; }
       return input.color;`
    : outline
      ? `let edge = max(0.000001, 0.5 * fwidth(r));
         let inner = appearanceUniforms.innerRadius;
         let rim = smoothstep(inner - edge, inner + edge, r);
         let color = mix(input.color, appearanceUniforms.outlineColor, rim);
         return vec4f(color.rgb, color.a * (1.0 - smoothstep(0.5 - edge, 0.5 + edge, r)));`
      : `return vec4f(input.color.rgb, input.color.a * (1.0 - smoothstep(0.2, 0.5, r)));`;
  return `
fn fragmentMain(input: PrimitiveFragmentInput) -> vec4f {
  let r = length(input.pointCoord - vec2f(0.5));
  ${shade}
}`;
}

function vertexColor() {
  return new Material({
    fabric: { type: "Color", uniforms: { color: Color.WHITE } },
    translucent: true,
  });
}

export function timedAppearance(style: TimedStyle) {
  const { isPoint, diameter, fillDiameter, outline } = style;
  const material = vertexColor();
  const options = {
    material,
    translucent: true,
    renderState: new MaterialAppearance({ material, flat: true }).renderState,
    uniforms: {
      residentWindow: style.window,
      ...(outline && {
        outlineColor: outline.color,
        innerRadius: (0.5 * fillDiameter) / diameter,
      }),
    },
    vertexShaderSource: isPoint ? pointVertex : undefined,
    fragmentShaderSource: isPoint ? points(style) : lineFragment,
  };
  return {
    material,
    appearance: new Appearance(options),
    timeAttribute: "st",
    colorAttribute: "color",
    timeComponents: 2,
    primitiveOptions: isPoint ? { pointSize: diameter } : { timeWindow: style.lineCandidates ?? style.window },
  };
}

export function timedPolyline(staged: boolean) {
  const material = vertexColor();
  const window = new Cartesian4(staged ? 1 : 0, 0, staged ? -1 : 1, 0);
  const options = {
    material,
    uniforms: { residentWindow: window },
    fragmentShaderSource: lineFragment,
  };
  return {
    material,
    appearance: new PolylineMaterialAppearance(options),
    setWindow(start: number[], end: number[]) {
      [window.x, window.y] = start;
      [window.z, window.w] = end;
    },
  };
}
