/** Newest at ground level; oldest at the top. Source timestamps stay unchanged. */
export function timeElevationFraction(epoch: number, lo: number, hi: number) {
  if (hi <= lo) return 0;
  return 1 - Math.max(0, Math.min(1, (epoch - lo) / (hi - lo)));
}
