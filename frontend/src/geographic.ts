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

/** Latitude sampling for geographic and Web Mercator image rows. */
export function latitudeAt(north: number, south: number, fraction: number, mercatorRows: boolean) {
  if (!mercatorRows) return north + (south - north) * fraction;
  const y = (latitude: number) => Math.log(Math.tan(Math.PI / 4 + Math.max(-85.05112878, Math.min(85.05112878, latitude)) * Math.PI / 360));
  return Math.atan(Math.sinh(y(north) + (y(south) - y(north)) * fraction)) * 180 / Math.PI;
}
