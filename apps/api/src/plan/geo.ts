// Distances and walking times.

const WALK_SPEED_MPS = 1.25; // same as router-config.json walk.speed
// Streets are longer than the straight line; 1.4 is the mean network-to-
// straight-line ratio for walking (Boscoe et al. 2012).
const WALK_CIRCUITY = 1.4;

export function metresBetween(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h))); // min: float rounding can push it past 1
}

// Estimated walking time (s) between two points, from the straight line.
export const walkSeconds = (aLat: number, aLon: number, bLat: number, bLon: number) =>
  Math.round((metresBetween(aLat, aLon, bLat, bLon) * WALK_CIRCUITY) / WALK_SPEED_MPS);
