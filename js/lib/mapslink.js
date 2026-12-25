// Parses a pasted Google Maps link or raw "lat,lng" text into coordinates.
// Pure: no DOM, no network. Short links must be resolved by the caller
// (through the resolve-maps-link server function) and parsed again.

const NUM = '(-?\\d{1,3}(?:\\.\\d+)?)';
const PAIR_RE = new RegExp(`^\\s*\\(?\\s*${NUM}\\s*[,;\\s]\\s*${NUM}\\s*\\)?\\s*$`);
const PAIR_ANYWHERE_RE = new RegExp(`${NUM}\\s*,\\s*${NUM}`);
const PIN_RE = /!3d(-?\d{1,3}(?:\.\d+)?)!4d(-?\d{1,3}(?:\.\d+)?)/;
const AT_RE = /@(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/;
const COORD_PARAMS = ['q', 'query', 'destination', 'daddr', 'll', 'center', 'sll'];

/**
 * @typedef {{lat: number, lng: number}} LatLng
 */

function valid(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
    && !(lat === 0 && lng === 0);
}

function pair(a, b) {
  const lat = Number(a);
  const lng = Number(b);
  return valid(lat, lng) ? { lat, lng } : null;
}

/**
 * Raw coordinates typed or pasted: "17.3850, 78.4867", "17.3850 78.4867",
 * "(17.3850,78.4867)".
 * @param {string} text
 * @returns {LatLng|null}
 */
export function parseLatLngText(text) {
  if (typeof text !== 'string') return null;
  const m = PAIR_RE.exec(text.trim());
  return m ? pair(m[1], m[2]) : null;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/**
 * Coordinates from a Google Maps URL. Prefers the exact place pin
 * (!3d..!4d..), then coordinate query parameters, then the @lat,lng viewport.
 * @param {string} rawUrl
 * @returns {LatLng|null}
 */
export function extractCoordsFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const text = rawUrl.trim();
  const decoded = safeDecode(text);

  const pin = PIN_RE.exec(decoded);
  if (pin) {
    const p = pair(pin[1], pin[2]);
    if (p) return p;
  }

  let url = null;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  if (url) {
    for (const name of COORD_PARAMS) {
      const value = url.searchParams.get(name);
      if (!value) continue;
      const v = value.replace(/^loc:/i, '').trim();
      const exact = parseLatLngText(v);
      if (exact) return exact;
      const loose = PAIR_ANYWHERE_RE.exec(v);
      if (loose && /^[\s\d.,+\-()]*$/.test(v.replace(/^[a-z]+:/i, ''))) {
        const p = pair(loose[1], loose[2]);
        if (p) return p;
      }
    }
  }

  const at = AT_RE.exec(decoded);
  if (at) {
    const p = pair(at[1], at[2]);
    if (p) return p;
  }
  return null;
}

/**
 * True for Google Maps short links that need resolving on the server.
 * @param {string} rawUrl
 */
export function isShortMapsLink(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl).trim());
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'maps.app.goo.gl') return true;
  if (host === 'goo.gl' && url.pathname.startsWith('/maps')) return true;
  if (host === 'g.co' && url.pathname.startsWith('/kgs')) return true;
  return false;
}

/** True when the text looks like a URL. */
export function looksLikeUrl(text) {
  return /^https?:\/\//i.test(String(text || '').trim());
}

/**
 * Classifies pasted input.
 * @param {string} text
 * @returns {{kind: 'coords', lat: number, lng: number, url: string|null}
 *   | {kind: 'short', url: string}
 *   | {kind: 'none', reason: string}}
 */
export function parseMapsInput(text) {
  const value = String(text || '').trim();
  if (!value) return { kind: 'none', reason: 'Paste a Google Maps link or coordinates first.' };

  const raw = parseLatLngText(value);
  if (raw) return { kind: 'coords', ...raw, url: null };

  if (looksLikeUrl(value)) {
    if (isShortMapsLink(value)) return { kind: 'short', url: value };
    const c = extractCoordsFromUrl(value);
    if (c) return { kind: 'coords', ...c, url: value };
    return {
      kind: 'none',
      reason: 'This link has no coordinates. Open it in Google Maps, wait for the map to load, then copy the address bar again.',
    };
  }
  return { kind: 'none', reason: 'Enter coordinates like "17.3850, 78.4867" or paste a Google Maps link.' };
}
