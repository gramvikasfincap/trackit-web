// Display formatters and human-readable labels. Pure: no DOM, no globals.

export const STATUS_LABELS = Object.freeze({
  pending: 'Pending',
  visited: 'Visited',
  missed: 'Missed',
  on_duty: 'On duty',
  off_duty: 'Off duty',
  on_break: 'On break',
  location_off: 'Location off',
  signal_lost: 'Signal lost',
});

export const ROLE_LABELS = Object.freeze({
  admin: 'Admin',
  branch_manager: 'Branch Manager',
  field_officer: 'Field Officer',
});

export const PLACE_TYPE_LABELS = Object.freeze({
  center: 'Center',
  village: 'Village',
  other: 'Other',
});

export const ALERT_TYPE_LABELS = Object.freeze({
  location_off: 'Location off',
  signal_lost: 'Signal lost',
  geofence_missed: 'Geofence missed',
  gathering: 'Gathering',
  long_break: 'Long break',
  mock_location: 'Fake location',
  fence_exit: 'Fence crossed',
  visit_outside_fence: 'Visit away from customer',
});

export const FENCE_SCOPE_LABELS = Object.freeze({
  branch: 'Branch',
  staff: 'Staff',
  customer: 'Customer',
});

export const SEVERITY_LABELS = Object.freeze({
  info: 'Info',
  warning: 'Warning',
  critical: 'Critical',
});

export const AUDIENCE_LABELS = Object.freeze({
  admin: 'Admin only',
  branch_manager: 'Branch manager',
});

export const VISIT_KIND_LABELS = Object.freeze({
  task: 'Assigned place',
  customer: 'Customer capture',
  meeting: 'Customer meeting',
});

export const BREAK_KIND_LABELS = Object.freeze({
  declared: 'Declared',
  detected: 'Detected idle',
});

export const FLAG_LABELS = Object.freeze({
  no_duty: 'No duty',
  no_tasks: 'No places assigned',
  missed_locations: 'Missed places',
  long_break: 'Long break',
  location_off: 'Location off',
  gathering: 'Gathering',
  mock_location: 'Fake GPS',
});

export const FLAG_SEVERITY = Object.freeze({
  no_duty: 'critical',
  no_tasks: 'info',
  missed_locations: 'warning',
  long_break: 'warning',
  location_off: 'warning',
  gathering: 'critical',
  mock_location: 'critical',
});

/** Label from a lookup table, falling back to a readable version of the key. */
export function labelFor(table, key) {
  if (key === null || key === undefined || key === '') return '-';
  return table[key] || String(key).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Duration as "2 h 05 min", "1 h", "45 min" or "0 min".
 * @param {number|null|undefined} seconds
 */
export function formatDuration(seconds) {
  if (!isNum(seconds)) return '-';
  const totalMin = Math.round(Math.max(0, seconds) / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${String(m).padStart(2, '0')} min`;
}

/**
 * Distance as "850 m" or "12.4 km".
 * @param {number|null|undefined} metres
 */
export function formatDistance(metres) {
  if (!isNum(metres)) return '-';
  const m = Math.max(0, metres);
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

/** Kilometres as a bare number string with one decimal, for "<n> km" slots. */
export function formatKm(metres) {
  if (!isNum(metres)) return '0.0';
  return (Math.max(0, metres) / 1000).toFixed(1);
}

/** Battery as "85%" or "-". */
export function formatBattery(pct) {
  if (!isNum(pct)) return '-';
  return `${Math.round(pct)}%`;
}

/** Severity for a battery level (data-severity), or null when unknown. */
export function batterySeverity(pct) {
  if (!isNum(pct)) return null;
  if (pct < 15) return 'critical';
  if (pct < 30) return 'warning';
  return 'info';
}

/**
 * "just now", "4 min ago", "2 h ago", "3 days ago".
 * @param {string|number|Date|null|undefined} value
 * @param {number} [nowMs]
 */
export function formatRelative(value, nowMs = Date.now()) {
  if (value === null || value === undefined || value === '') return '-';
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (Number.isNaN(t)) return '-';
  const sec = Math.round((nowMs - t) / 1000);
  if (sec < 45) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.floor(h / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** data-severity for an efficiency score: >=80 info (ok), 50-79 warning, <50 critical. */
export function efficiencySeverity(score) {
  if (!isNum(score)) return 'info';
  if (score >= 80) return 'info';
  if (score >= 50) return 'warning';
  return 'critical';
}

/**
 * Callout text for a day where breaks went over the allowance.
 * "Took 3 h 05 min of break time. Allowed: 1 h. Over by 2 h 05 min."
 */
export function breakMessage(totalBreakSeconds, allowedMinutes, excessSeconds) {
  const total = formatDuration(totalBreakSeconds);
  const allowed = formatDuration((Number(allowedMinutes) || 0) * 60);
  const over = formatDuration(excessSeconds);
  return `Took ${total} of break time. Allowed: ${allowed}. Over by ${over}.`;
}

/** Up to two initials from a full name. */
export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = parts[0][0] || '';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
}

/** First word of a name, for compact map labels. */
export function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}

/** "17.38500, 78.48670" */
export function formatCoords(lat, lng, digits = 5) {
  if (!isNum(lat) || !isNum(lng)) return '-';
  return `${lat.toFixed(digits)}, ${lng.toFixed(digits)}`;
}

/** Google Maps link that drops a pin on the coordinates. */
export function googleMapsUrl(lat, lng) {
  if (!isNum(lat) || !isNum(lng)) return 'https://www.google.com/maps';
  return `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`;
}
