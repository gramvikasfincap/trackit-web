// Office-timezone helpers built on Intl.DateTimeFormat. "Today" always means
// the calendar day in app_settings.timezone, never the browser's timezone.

const DEFAULT_TZ = 'Asia/Kolkata';
const cache = new Map();

/**
 * @param {string} key
 * @param {() => Intl.DateTimeFormat} make
 */
function fmt(key, make) {
  let f = cache.get(key);
  if (!f) {
    f = make();
    cache.set(key, f);
  }
  return f;
}

/** True when the string is a timezone Intl understands. */
export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function safeTz(tz) {
  return isValidTimeZone(tz) ? tz : DEFAULT_TZ;
}

/**
 * Wall-clock parts of an instant in a timezone.
 * @param {Date} date
 * @param {string} tz
 */
function partsOf(date, tz) {
  const f = fmt(`parts|${tz}`, () => new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }));
  /** @type {Record<string, number>} */
  const out = {};
  for (const p of f.formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  if (out.hour === 24) out.hour = 0;
  return out;
}

/** Offset of the timezone from UTC at that instant, in milliseconds. */
function offsetMs(date, tz) {
  const p = partsOf(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const whole = date.getTime() - date.getUTCMilliseconds();
  return asUtc - whole;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * Calendar date (YYYY-MM-DD) of an instant in the office timezone.
 * @param {Date|string|number} [date]
 * @param {string} [tz]
 */
export function localDateString(date = new Date(), tz = DEFAULT_TZ) {
  const d = date instanceof Date ? date : new Date(date);
  const p = partsOf(d, safeTz(tz));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** True for a real YYYY-MM-DD calendar date. */
export function isDateString(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/**
 * Adds whole days to a YYYY-MM-DD date.
 * @param {string} dateStr
 * @param {number} days
 */
export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/**
 * The UTC instant at which the given local calendar day starts.
 * Handles timezones with daylight saving by re-checking the offset.
 * @param {string} dateStr YYYY-MM-DD
 * @param {string} tz
 */
export function zonedMidnight(dateStr, tz = DEFAULT_TZ) {
  const zone = safeTz(tz);
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const off1 = offsetMs(new Date(guess), zone);
  let t = guess - off1;
  const off2 = offsetMs(new Date(t), zone);
  if (off2 !== off1) t = guess - off2;
  return new Date(t);
}

/**
 * UTC range [start, end) covering a local calendar day, as ISO strings for
 * PostgREST filters (gte start, lt end).
 * @param {string} dateStr
 * @param {string} tz
 */
export function dayRangeUtc(dateStr, tz = DEFAULT_TZ) {
  const start = zonedMidnight(dateStr, tz);
  const end = zonedMidnight(addDays(dateStr, 1), tz);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * Milliseconds until the next local midnight in the timezone.
 * @param {string} tz
 * @param {Date} [now]
 */
export function msUntilNextLocalDay(tz = DEFAULT_TZ, now = new Date()) {
  const today = localDateString(now, tz);
  const next = zonedMidnight(addDays(today, 1), tz);
  return Math.max(1000, next.getTime() - now.getTime());
}

function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "14:05" or "14:05:09" in the office timezone. */
export function formatTime(value, tz = DEFAULT_TZ, withSeconds = false) {
  const d = toDate(value);
  if (!d) return '-';
  const zone = safeTz(tz);
  const f = fmt(`time|${zone}|${withSeconds}`, () => new Intl.DateTimeFormat('en-IN', {
    timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  }));
  return f.format(d);
}

/** "24 Dec 2026, 14:05" in the office timezone. */
export function formatDateTime(value, tz = DEFAULT_TZ) {
  const d = toDate(value);
  if (!d) return '-';
  const zone = safeTz(tz);
  const f = fmt(`dt|${zone}`, () => new Intl.DateTimeFormat('en-IN', {
    timeZone: zone, hourCycle: 'h23', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  }));
  return f.format(d);
}

/** "24 Dec 2026" for an instant in the office timezone. */
export function formatDate(value, tz = DEFAULT_TZ) {
  const d = toDate(value);
  if (!d) return '-';
  const zone = safeTz(tz);
  const f = fmt(`d|${zone}`, () => new Intl.DateTimeFormat('en-IN', {
    timeZone: zone, day: 'numeric', month: 'short', year: 'numeric',
  }));
  return f.format(d);
}

/** "Thursday, 24 December 2026" for a YYYY-MM-DD calendar date. */
export function formatLongDate(dateStr) {
  if (!isDateString(dateStr)) return dateStr || '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const f = fmt('long', () => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }));
  return f.format(new Date(Date.UTC(y, m - 1, d, 12)));
}

/** "24 Dec 2026" for a YYYY-MM-DD calendar date. */
export function formatShortDate(dateStr) {
  if (!isDateString(dateStr)) return dateStr || '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const f = fmt('short', () => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
  }));
  return f.format(new Date(Date.UTC(y, m - 1, d, 12)));
}
