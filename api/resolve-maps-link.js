// Vercel serverless function: GET /api/resolve-maps-link?url=<google maps short link>
// Follows redirects by hand (max 5 hops, 5 s total) and returns { url: finalUrl }.
// Every hop is checked against the same allow-list, so this cannot be used to
// reach any other host.

const ALLOWED_HOSTS = new Set([
  'maps.app.goo.gl',
  'goo.gl',
  'g.co',
  'google.com',
  'www.google.com',
  'maps.google.com',
  'google.co.in',
  'www.google.co.in',
  'maps.google.co.in',
]);

const CONSENT_HOSTS = new Set(['consent.google.com', 'consent.google.co.in']);
const MAX_HOPS = 5;
const TIMEOUT_MS = 5000;

/**
 * True for an https URL on an allowed host, default port, no credentials.
 * @param {string} raw
 */
export function isAllowedUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === 'https:'
    && !u.username && !u.password
    && (u.port === '' || u.port === '443')
    && ALLOWED_HOSTS.has(u.hostname.toLowerCase());
}

function send(res, status, body, cache) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache || 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function readUrlParam(req) {
  if (req.query && typeof req.query.url === 'string') return req.query.url;
  try {
    return new URL(req.url, 'http://localhost').searchParams.get('url');
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return send(res, 405, { error: 'Method not allowed.' });
  }
  const raw = readUrlParam(req);
  if (!raw || raw.length > 2048 || !isAllowedUrl(raw)) {
    return send(res, 400, { error: 'Only Google Maps links (https) can be resolved.' });
  }

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let current = new URL(raw).toString();
  try {
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const r = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TRACKIT link resolver)', Accept: 'text/html' },
      });
      if (r.body) r.body.cancel().catch(() => {});
      if (r.status < 300 || r.status >= 400) {
        return send(res, 200, { url: current }, 'public, max-age=3600, s-maxage=86400');
      }
      const location = r.headers.get('location');
      if (!location) return send(res, 200, { url: current }, 'public, max-age=3600, s-maxage=86400');
      if (hop === MAX_HOPS) break;
      const next = new URL(location, current);
      if (isAllowedUrl(next.toString())) {
        current = next.toString();
        continue;
      }
      // Google's cookie-consent page carries the real address in ?continue=.
      // It is returned without being fetched, and only if it is allowed.
      const cont = CONSENT_HOSTS.has(next.hostname) ? next.searchParams.get('continue') : null;
      if (cont && isAllowedUrl(cont)) {
        return send(res, 200, { url: cont }, 'public, max-age=3600, s-maxage=86400');
      }
      return send(res, 422, { error: 'The link redirected to an unsupported site.' });
    }
    return send(res, 422, { error: 'Too many redirects.' });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return send(res, 502, { error: timedOut ? 'Google Maps took too long to answer.' : 'Could not open the link.' });
  }
}
