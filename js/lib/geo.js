// Geometry helpers. Pure: no DOM, no globals. Coordinates are degrees,
// distances metres. GeoJSON positions are [lng, lat].

export const EARTH_RADIUS_M = 6371000;

const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

/** True for a finite latitude in [-90, 90]. */
export function isLat(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= -90 && v <= 90;
}

/** True for a finite longitude in [-180, 180]. */
export function isLng(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= -180 && v <= 180;
}

/** Great-circle distance in metres (same formula as public.haversine_m). */
export function haversine(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Point reached by travelling a distance on a bearing.
 * @returns {[number, number]} [lng, lat]
 */
export function destinationPoint(lat, lng, bearingDeg, distanceM) {
  const delta = distanceM / EARTH_RADIUS_M;
  const theta = toRad(bearingDeg);
  const phi1 = toRad(lat);
  const lambda1 = toRad(lng);
  const sinPhi2 = Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta);
  const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
  const y = Math.sin(theta) * Math.sin(delta) * Math.cos(phi1);
  const x = Math.cos(delta) - Math.sin(phi1) * sinPhi2;
  const lambda2 = lambda1 + Math.atan2(y, x);
  let lngOut = toDeg(lambda2);
  lngOut = ((lngOut + 540) % 360) - 180;
  return [lngOut, toDeg(phi2)];
}

/**
 * True-radius circle as a closed GeoJSON polygon ring.
 * @param {number} lat
 * @param {number} lng
 * @param {number} radiusM
 * @param {number} [steps]
 * @returns {{type: 'Polygon', coordinates: number[][][]}}
 */
export function circlePolygon(lat, lng, radiusM, steps = 64) {
  const n = Math.max(8, Math.floor(steps));
  const ring = [];
  for (let i = 0; i < n; i += 1) {
    ring.push(destinationPoint(lat, lng, (i * 360) / n, radiusM));
  }
  ring.push(ring[0].slice());
  return { type: 'Polygon', coordinates: [ring] };
}

/**
 * GeoJSON Feature of a circle with properties attached.
 * @param {number} lat
 * @param {number} lng
 * @param {number} radiusM
 * @param {Record<string, unknown>} [properties]
 */
export function circleFeature(lat, lng, radiusM, properties = {}) {
  return { type: 'Feature', properties, geometry: circlePolygon(lat, lng, radiusM) };
}

/**
 * Bounding box of [lng, lat] positions, or null for none.
 * @param {Array<[number, number]>} positions
 * @returns {[[number, number], [number, number]] | null}
 */
export function boundsOf(positions) {
  let minLng = Infinity; let minLat = Infinity; let maxLng = -Infinity; let maxLat = -Infinity;
  for (const p of positions) {
    if (!p || !isLng(p[0]) || !isLat(p[1])) continue;
    if (p[0] < minLng) minLng = p[0];
    if (p[0] > maxLng) maxLng = p[0];
    if (p[1] < minLat) minLat = p[1];
    if (p[1] > maxLat) maxLat = p[1];
  }
  if (minLng === Infinity) return null;
  return [[minLng, minLat], [maxLng, maxLat]];
}

/** Linear interpolation. */
export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Positions to spread several markers around one point so none sits exactly
 * on the point itself (or on each other).
 * @returns {Array<[number, number]>} [lng, lat] for each index
 */
export function spreadAround(lat, lng, count, distanceM = 30) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const bearing = 45 + (i * 360) / Math.max(1, count);
    out.push(destinationPoint(lat, lng, bearing, distanceM));
  }
  return out;
}
