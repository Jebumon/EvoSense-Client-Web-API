/** Geography helpers for geofences and odometer distance. All distances are in metres. */

export type LatLng = { lat: number; lng: number };

const EARTH_RADIUS_M = 6_371_008.8;
const toRad = (deg: number) => (deg * Math.PI) / 180;

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export type GeofenceShape =
  | { type: 'circle'; center: LatLng; radiusM: number }
  | { type: 'polygon'; points: LatLng[] };

export function isValidLatLng(p: unknown): p is LatLng {
  const v = p as LatLng | null;
  return !!v && Number.isFinite(v.lat) && Number.isFinite(v.lng) && Math.abs(v.lat) <= 90 && Math.abs(v.lng) <= 180;
}

/** Local flat projection (metres) around a reference point; fine for geofence-sized areas. */
function project(p: LatLng, ref: LatLng): [number, number] {
  const x = toRad(p.lng - ref.lng) * Math.cos(toRad(ref.lat)) * EARTH_RADIUS_M;
  const y = toRad(p.lat - ref.lat) * EARTH_RADIUS_M;
  return [x, y];
}

function pointInPolygon(point: [number, number], poly: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > point[1] !== yj > point[1] && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distanceToSegment(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/**
 * Signed distance from the shape's edge in metres: negative inside, positive outside, 0 on the edge.
 * Used with a small margin so a position that jitters around the edge does not fire enter/exit repeatedly.
 */
export function signedDistanceToShape(point: LatLng, shape: GeofenceShape): number {
  if (shape.type === 'circle') return haversineMeters(point, shape.center) - shape.radiusM;
  const ref = shape.points[0];
  const poly = shape.points.map((p) => project(p, ref));
  const pt = project(point, ref);
  let min = Infinity;
  for (let i = 0; i < poly.length; i++) min = Math.min(min, distanceToSegment(pt, poly[i], poly[(i + 1) % poly.length]));
  return pointInPolygon(pt, poly) ? -min : min;
}

/** How far past the edge a position must be before the state flips back (metres). */
export function hysteresisMeters(shape: GeofenceShape): number {
  if (shape.type === 'circle') return Math.min(20, Math.max(5, shape.radiusM * 0.1));
  return 15;
}

/**
 * Next inside/outside state for a position. Entering happens as soon as the position is inside;
 * leaving needs the position to be clearly outside (beyond the margin).
 */
export function nextInsideState(wasInside: boolean, point: LatLng, shape: GeofenceShape): boolean {
  const d = signedDistanceToShape(point, shape);
  if (wasInside) return d <= hysteresisMeters(shape);
  return d <= 0;
}

/** A polygon is valid with 3 to 200 real points. */
export function validateShape(shape: GeofenceShape): string | null {
  if (shape.type === 'circle') {
    if (!isValidLatLng(shape.center)) return 'The centre must be a valid latitude and longitude';
    if (!Number.isFinite(shape.radiusM) || shape.radiusM < 10 || shape.radiusM > 500_000) return 'The radius must be between 10 m and 500 km';
    return null;
  }
  if (!Array.isArray(shape.points) || shape.points.length < 3) return 'A polygon needs at least 3 points';
  if (shape.points.length > 200) return 'A polygon can have at most 200 points';
  if (!shape.points.every(isValidLatLng)) return 'Every polygon point must be a valid latitude and longitude';
  return null;
}
