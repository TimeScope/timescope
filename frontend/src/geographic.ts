import type { Bounds } from "./types";

/** Test geographic rectangles, including intervals that cross the date line. */
export function boundsOverlap(a: Bounds, b: Bounds) {
  if (a[1] >= b[3] || b[1] >= a[3]) return false;
  const aEast = a[2] < a[0] ? a[2] + 360 : a[2];
  const bEast = b[2] < b[0] ? b[2] + 360 : b[2];
  return [-360, 0, 360].some(
    (offset) => a[0] < bEast + offset && b[0] + offset < aEast,
  );
}

export const mercatorLimit = 85.0511287798066;
export const mercatorY = (latitude: number) =>
  Math.asinh(Math.tan(Math.max(-mercatorLimit, Math.min(mercatorLimit, latitude)) * Math.PI / 180));

/** Latitude sampling for geographic and Web Mercator image rows. */
export function latitudeAt(north: number, south: number, fraction: number, mercatorRows: boolean) {
  if (!mercatorRows) return north + (south - north) * fraction;
  return Math.atan(Math.sinh(mercatorY(north) + (mercatorY(south) - mercatorY(north)) * fraction)) * 180 / Math.PI;
}

/** Composite the intersecting part of one image, wrapping longitude and reprojecting rows as needed. */
export function drawRaster(
  context: CanvasRenderingContext2D,
  image: CanvasImageSource & { width: number; height: number },
  source: number[],
  target: number[],
  sourceGeographic: boolean,
  targetGeographic: boolean,
  replace = false,
) {
  const sourceY = sourceGeographic ? (n: number) => n : mercatorY;
  const targetY = targetGeographic ? (n: number) => n : mercatorY;
  const [width, height] = [context.canvas.width, context.canvas.height];
  const [west, south, east, north] = target;
  const farEast = east < west ? east + 360 : east;
  const sourceWidth = source[2] - source[0] + (source[2] < source[0] ? 360 : 0);
  const latitudeLimit = sourceGeographic && targetGeographic ? 90 : mercatorLimit;
  const top = Math.min(north, source[3], latitudeLimit);
  const bottom = Math.max(south, source[1], -latitudeLimit);
  if (top <= bottom || sourceWidth <= 0) return false;
  const targetHeight = targetY(north) - targetY(south);
  const sourceHeight = sourceY(source[3]) - sourceY(source[1]);
  if (targetHeight <= 0 || sourceHeight <= 0) return false;
  const y = (lat: number) => (targetY(north) - targetY(lat)) / targetHeight * height;
  const sy = (lat: number) => (sourceY(source[3]) - sourceY(lat)) / sourceHeight * image.height;
  let drawn = false;
  for (const shift of [-360, 0, 360]) {
    const left = source[0] + shift;
    const w = Math.max(left, west);
    const e = Math.min(left + sourceWidth, farEast);
    if (w >= e) continue;
    const x = (w - west) / (farEast - west) * width;
    const dw = (e - w) / (farEast - west) * width;
    const sx = (w - left) / sourceWidth * image.width;
    const sw = (e - w) / sourceWidth * image.width;
    const dy = y(top);
    const dh = y(bottom) - dy;
    if (dh <= 0) continue;
    if (replace) context.clearRect(x, dy, dw, dh);
    if (sourceGeographic === targetGeographic) {
      context.drawImage(image, sx, sy(top), sw, sy(bottom) - sy(top), x, dy, dw, dh);
    } else {
      context.save();
      context.beginPath();
      context.rect(x, dy, dw, dh);
      context.clip();
      for (let row = Math.max(0, Math.floor(dy)); row < Math.min(height, Math.ceil(dy + dh)); row++) {
        const lat = latitudeAt(north, south, (row + 0.5) / height, !targetGeographic);
        const sample = Math.max(0, Math.min(image.height - 1, sy(lat) - 0.5));
        context.drawImage(image, sx, sample, sw, 1, x, row, dw, 1);
      }
      context.restore();
    }
    drawn = true;
  }
  return drawn;
}
