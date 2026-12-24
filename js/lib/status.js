// Field officer live status from an officer_live row. Pure.

/** Sort order: problems first. */
export const STATUS_ORDER = Object.freeze({
  location_off: 0,
  signal_lost: 1,
  on_break: 2,
  on_duty: 3,
  off_duty: 4,
});

/**
 * Status of a field officer right now.
 * Only an officer who is on duty can be location_off / signal_lost: after
 * duty ends the phone stops reporting, which is expected.
 * @param {{on_duty?: boolean, on_break?: boolean, location_enabled?: boolean, recorded_at?: string|null}|null|undefined} live
 * @param {number} nowMs
 * @param {number} signalTimeoutMinutes
 * @returns {{status: 'on_duty'|'off_duty'|'on_break'|'location_off'|'signal_lost', stale: boolean}}
 */
export function officerStatus(live, nowMs, signalTimeoutMinutes) {
  if (!live || !live.on_duty) return { status: 'off_duty', stale: false };
  const last = live.recorded_at ? Date.parse(live.recorded_at) : NaN;
  const timeoutMs = Math.max(1, Number(signalTimeoutMinutes) || 5) * 60000;
  const stale = !Number.isFinite(last) || nowMs - last > timeoutMs;
  if (live.location_enabled === false) return { status: 'location_off', stale };
  if (stale) return { status: 'signal_lost', stale: true };
  if (live.on_break) return { status: 'on_break', stale: false };
  return { status: 'on_duty', stale: false };
}

/** True when the status needs a manager's attention. */
export function isProblem(status) {
  return status === 'location_off' || status === 'signal_lost';
}
