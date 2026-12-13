import type { Cartesian3, Matrix4, PointPrimitive, PointPrimitiveCollection } from "cesium";
import type { Point } from "./types";

type Projection = {
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  pixelRatio: number;
  map?: (lon: number, lat: number) => { x: number; y: number } | undefined;
  time?: TimeProjection;
  wide?: boolean;
  camera: Cartesian3;
  matrix: Matrix4;
};

type TimeProjection = {
  metersPerDegree: number;
  base: number;
  elevation: (epoch: number) => number;
  stems: boolean;
  // Nearer views need a GPU pick. The projection includes a focal length in pixels.
  minDepth: number;
};
type Circle = { id: string; x: number; y: number; depth: number; radius: number };
type Stem = { x: number; y: number; dx: number; dy: number; depth: number; ground: number };

// The WebGPU point shader adds three drawing-buffer pixels to the diameter.
function pickRadius(g: PointPrimitive, pixelRatio: number) {
  return ((g.pixelSize + 2 * g.outlineWidth) * pixelRatio + 3) * 0.5;
}

// First ring of Cesium's center-out pick in drawing-buffer coordinates, Y down.
const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

// Time and distant globe use logarithmic depth. Guard the absolute
// position error as well as depth precision at planetary distances.
const depthGuard = (depth: number) => Math.max(40, depth * 0.000012);
const wideMargin = 0.03;

function mayCover(stem: Stem, x: number, y: number, depth: number) {
  const limit = depth * 1.00005;
  if (stem.depth > limit) return false;
  const { dx, dy } = stem;
  const u = x - stem.x, v = y - stem.y;
  const length2 = dx * dx + dy * dy;
  // Half a pixel diagonal plus the projection guard, including endpoints.
  const t = length2 ? Math.max(0, Math.min(1, (u * dx + v * dy) / length2)) : 0;
  if ((u - t * dx) ** 2 + (v - t * dy) ** 2 > 0.75 ** 2) return false;
  // Depth along a projected line is perspective-correct. Use the nearest
  // possible fragment over a full pixel toward the top of the stem.
  if (t === 0) return true;
  const near = Math.max(0, t - 1 / Math.sqrt(length2));
  return (1 - near) / stem.depth + near / stem.ground >= 1 / limit;
}

function timeEvent(
  cx: number, cy: number, glyphs: PointPrimitiveCollection, points: readonly Point[],
  { width, height, pixelRatio, matrix: m }: Projection, time: TimeProjection,
) {
  // Flat Columbus coordinates are (height, east, north). Never interpolate
  // through the seam, camera plane or an unknown vertical reference.
  if (cx < 1 || cy < 1 || cx >= width - 1 || cy >= height - 1 || !(m[3] < 0)) return;
  const circles: Circle[] = [], lines: Stem[] = [];
  for (let i = 0; i < points.length; i++) {
    const g = glyphs.get(i), p = points[i];
    if (!g.show || g.id?.kind !== "event" || g.id.id !== p.id ||
        Math.abs(p.lat) >= 90 || Math.abs(p.lon) >= 180) return;
    const h = time.base + time.elevation(p.time);
    const east = time.metersPerDegree * p.lon, north = time.metersPerDegree * p.lat;
    const w = m[7] * east + m[11] * north + m[15];
    const depth = w + m[3] * h;
    if (!(depth >= time.minDepth && h >= time.base)) return;
    const u = m[4] * east + m[8] * north + m[12];
    const v = m[5] * east + m[9] * north + m[13];
    const x = (1 + (u + m[0] * h) / depth) * width * 0.5 - cx;
    const y = (1 - (v + m[1] * h) / depth) * height * 0.5 - cy;
    const radius = pickRadius(g, pixelRatio);
    if (!(radius >= 2 && Number.isFinite(x + y))) return;
    if (x * x + y * y <= (radius + 2) ** 2) {
      if (g.color.alpha !== 1 || g.outlineColor.alpha !== 1 || circles.length >= 128) return;
      circles.push({ id: p.id, x, y, depth, radius });
    }
    if (!time.stems || p.inferred) continue;
    const ground = w + m[3] * time.base;
    const gx = (1 + (u + m[0] * time.base) / ground) * width * 0.5 - cx;
    const gy = (1 - (v + m[1] * time.base) / ground) * height * 0.5 - cy;
    if ((x > 2 && gx > 2) || (x < -2 && gx < -2) ||
        (y > 2 && gy > 2) || (y < -2 && gy < -2)) continue;
    if (lines.length >= 256) return;
    lines.push({ x, y, dx: gx - x, dy: gy - y, depth, ground });
  }
  if (!circles.length) return;
  circles.sort((a, b) => a.depth - b.depth);
  let expected: string | undefined;
  for (const [x, y] of ring) {
    let front: Circle | undefined;
    for (const c of circles) {
      if (front && c.depth - front.depth > depthGuard(front.depth)) break;
      const d2 = (c.x - x) ** 2 + (c.y - y) ** 2;
      if (d2 > (c.radius + wideMargin) ** 2) continue;
      if (front || d2 >= (c.radius - wideMargin) ** 2) return;
      front = c;
    }
    // Stems have no ID, but they can mask the pixel. Only accept an ID
    // when every prior pixel agrees and at least one is clear of stems.
    if (!front || (expected !== undefined && expected !== front.id)) return;
    expected = front.id;
    const depth = front.depth;
    if (!lines.some(s => mayCover(s, x, y, depth))) return expected;
  }
}

// Both opaque and translucent pick passes write depth using LEQUAL.
// Resolve only unambiguous hits in Cesium's center-out search order.
export function centerEvent(
  x: number, y: number, glyphs: PointPrimitiveCollection,
  points: readonly Point[], projection: Projection,
): string | undefined {
  const { width, height, scaleX, scaleY, pixelRatio, map, matrix: m, camera } = projection;
  const cx = Math.floor(x * scaleX) + 0.5, cy = Math.floor(y * scaleY) + 0.5;
  if (!(cx >= 0 && cx < width && cy >= 0 && cy < height && pixelRatio > 0)) return;

  // Allow for subpixel rasterization and high/low position rounding. Defer
  // close views, ambiguous edges, depth ties and the horizon to the GPU.
  if (projection.time) return timeEvent(cx, cy, glyphs, points, projection, projection.time);
  // In distant views meters of world-space rounding project to less than
  // a few hundredths of a pixel. Keep the wider guard for close zooms.
  const margin = projection.wide ? wideMargin : 0.15;
  let winner: string | undefined, rim: string | undefined;
  let nearest = Infinity, second = Infinity;
  let uncertain = false;
  for (let i = 0; i < points.length; i++) {
    const g = glyphs.get(i);
    const p = points[i];
    if (g.id?.kind !== "event" || g.id.id !== p.id) return;
    if (!g.show) continue;
    let du: number, dv: number, depth = 0;
    if (map) {
      const q = map(p.lon, p.lat);
      if (!q) return;
      du = q.x * scaleX - cx;
      dv = q.y * scaleY - cy;
    } else {
      const { x, y, z } = g.position;
      depth = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (depth <= 0) continue;
      if (depth < 10000) return;
      du = (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / depth) * width * 0.5 - cx;
      dv = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / depth) * height * 0.5 - cy;
    }
    const radius = pickRadius(g, pixelRatio);
    const distance2 = du * du + dv * dv;
    if (!(radius >= 2 && Number.isFinite(distance2))) return;
    if (distance2 > (radius + margin) ** 2) continue;
    if (g.color.alpha !== 1 || g.outlineColor.alpha !== 1) return;
    const d = Math.sqrt(distance2);
    if (map) {
      // In 2D all depths are equal. The last rim wins over all opaque
      // interiors. For smoothstep(0, 2, t) = 0.005 the offset is 0.083 px.
      const threshold = radius - 1.917;
      if (d >= radius - margin || Math.abs(d - threshold) <= margin) {
        // Only a later, unambiguous rim can supersede this uncertain hit.
        rim = winner = undefined;
        uncertain = true;
      } else if (d > threshold) {
        rim = p.id;
        uncertain = false;
      } else winner = p.id;
    } else if (depth < nearest) {
      second = nearest;
      nearest = depth;
      const { x, y, z } = g.position;
      const facing = x * (camera.x - x) + y * (camera.y - y) + z * (camera.z - z);
      // Stay well inside the limb even on an oblate globe. A point on
      // the far side may be projected here but hidden by the ellipsoid.
      const visible = facing > depth * Math.hypot(x, y, z) * 0.08;
      winner = d < radius - margin && visible ? p.id : undefined;
    } else second = Math.min(second, depth);
  }
  if (map) return uncertain ? undefined : rim ?? winner;
  const separation = projection.wide ? depthGuard(nearest) : nearest * 0.00025;
  if (second - nearest > separation) return winner;
}
