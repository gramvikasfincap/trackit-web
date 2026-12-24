// Route replay maths. Pure: no DOM, no globals.
//
// Playback runs on a "virtual" clock: real time between consecutive points,
// except that any gap longer than maxGapMs (phone idle, no signal) is
// compressed to maxGapMs so playback never stalls on a long pause.

import { haversine, lerp } from './geo.js';

export const DEFAULT_MAX_GAP_MS = 5 * 60 * 1000;
export const MAX_ACCURACY_M = 100;

/**
 * @typedef {{t: number, lat: number, lng: number, acc?: number|null, mock?: boolean}} ReplayPoint
 * @typedef {{
 *   points: ReplayPoint[], vt: Float64Array, cum: Float64Array,
 *   duration: number, start: number, end: number, total: number
 * }} Playback
 */

/** A point counts towards distance unless it is fake GPS or worse than 100 m. */
export function isUsablePoint(p) {
  if (!p || p.mock) return false;
  return p.acc === null || p.acc === undefined || p.acc <= MAX_ACCURACY_M;
}

/**
 * Prepares points for playback: sorts them, builds the compressed virtual
 * timeline and the cumulative distance.
 * @param {ReplayPoint[]} input
 * @param {{maxGapMs?: number}} [opts]
 * @returns {Playback}
 */
export function buildPlayback(input, opts = {}) {
  const maxGap = Math.max(1, opts.maxGapMs ?? DEFAULT_MAX_GAP_MS);
  const points = (input || [])
    .filter((p) => p && Number.isFinite(p.t) && Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .slice()
    .sort((a, b) => a.t - b.t);
  const n = points.length;
  const vt = new Float64Array(n);
  const cum = new Float64Array(n);
  let lastUsable = -1;
  for (let i = 0; i < n; i += 1) {
    if (i > 0) {
      const gap = Math.max(0, points[i].t - points[i - 1].t);
      vt[i] = vt[i - 1] + Math.min(gap, maxGap);
      cum[i] = cum[i - 1];
    }
    if (isUsablePoint(points[i])) {
      if (lastUsable >= 0) {
        const a = points[lastUsable];
        cum[i] += haversine(a.lat, a.lng, points[i].lat, points[i].lng);
      }
      lastUsable = i;
    }
  }
  return {
    points,
    vt,
    cum,
    duration: n ? vt[n - 1] : 0,
    start: n ? points[0].t : 0,
    end: n ? points[n - 1].t : 0,
    total: n ? cum[n - 1] : 0,
  };
}

/** Largest index i with arr[i] <= v (arr ascending, non-empty). */
function floorIndex(arr, v, len) {
  let lo = 0;
  let hi = len - 1;
  if (v <= arr[0]) return 0;
  if (v >= arr[hi]) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (arr[mid] <= v) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Interpolated position, real timestamp and distance at a virtual time.
 * @param {Playback} pb
 * @param {number} v virtual milliseconds from the start
 */
export function sampleAt(pb, v) {
  const n = pb.points.length;
  if (!n) return null;
  const clamped = Math.max(0, Math.min(pb.duration, v));
  const i = floorIndex(pb.vt, clamped, n);
  if (i >= n - 1) {
    const last = pb.points[n - 1];
    return { lat: last.lat, lng: last.lng, time: last.t, index: n - 1, fraction: 0, distance: pb.total };
  }
  const a = pb.points[i];
  const b = pb.points[i + 1];
  const span = pb.vt[i + 1] - pb.vt[i];
  const f = span > 0 ? (clamped - pb.vt[i]) / span : 0;
  return {
    lat: lerp(a.lat, b.lat, f),
    lng: lerp(a.lng, b.lng, f),
    time: lerp(a.t, b.t, f),
    index: i,
    fraction: f,
    distance: lerp(pb.cum[i], pb.cum[i + 1], f),
  };
}

/**
 * Virtual time for a real timestamp (used when an event in the day timeline
 * is clicked).
 * @param {Playback} pb
 * @param {number} realMs
 */
export function virtualTimeAt(pb, realMs) {
  const n = pb.points.length;
  if (!n || realMs <= pb.start) return 0;
  if (realMs >= pb.end) return pb.duration;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pb.points[mid].t <= realMs) lo = mid; else hi = mid - 1;
  }
  const a = pb.points[lo];
  const b = pb.points[Math.min(lo + 1, n - 1)];
  const span = b.t - a.t;
  const f = span > 0 ? (realMs - a.t) / span : 0;
  return lerp(pb.vt[lo], pb.vt[Math.min(lo + 1, n - 1)], f);
}

/**
 * Next virtual time after a frame.
 * @param {number} v current virtual time
 * @param {number} frameMs wall-clock milliseconds since the last frame
 * @param {number} speed multiple of real time
 * @param {number} duration
 */
export function advance(v, frameMs, speed, duration) {
  const step = Math.max(0, Math.min(frameMs, 250)) * Math.max(0, speed);
  return Math.min(duration, v + step);
}

/** Slider position (0..max) for a virtual time. */
export function toSlider(v, duration, max = 1000) {
  if (!(duration > 0)) return 0;
  return Math.round((Math.max(0, Math.min(duration, v)) / duration) * max);
}

/** Virtual time for a slider position (0..max). */
export function fromSlider(pos, duration, max = 1000) {
  if (!(duration > 0)) return 0;
  return (Math.max(0, Math.min(max, pos)) / max) * duration;
}
