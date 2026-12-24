// Small helpers shared by several views.

import { state, fieldOfficers, branchName } from '../store.js';
import { officerStatus } from '../lib/status.js';
import { STATUS_LABELS, labelFor } from '../lib/format.js';
import { field } from '../lib/dom.js';

/** Options for an officer <select>. */
export function officerOptions(opts = {}) {
  return fieldOfficers(opts).map((p) => {
    const parts = [p.full_name];
    if (p.employee_code) parts.push(`(${p.employee_code})`);
    if (state.me?.role === 'admin' && p.branch_id && !state.branchFilter) parts.push(`- ${branchName(p.branch_id)}`);
    if (!p.is_active) parts.push('[inactive]');
    return { value: p.id, label: parts.join(' ') };
  });
}

/** Options for a branch <select>. */
export function branchOptions() {
  return [...state.branches.values()]
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((b) => ({ value: b.id, label: b.name }));
}

/** Live status of an officer right now. */
export function statusOf(officerId, nowMs = Date.now()) {
  return officerStatus(state.live.get(officerId), nowMs, state.settings.signal_timeout_minutes);
}

/** Today's task counts for one officer. */
export function taskCounts(officerId) {
  let assigned = 0;
  let visited = 0;
  for (const t of state.tasks.values()) {
    if (t.officer_id !== officerId) continue;
    assigned += 1;
    if (t.status === 'visited') visited += 1;
  }
  return { assigned, visited };
}

/** Today's server-computed distance for one officer, metres. */
export function distanceToday(officerId) {
  const s = state.sessions.get(officerId);
  return s ? Number(s.total_distance_m) || 0 : 0;
}

/**
 * Sets a status chip (data-field="status_label") text and data-status.
 * @param {Element} root
 * @param {string} status
 */
export function setStatusChip(root, status) {
  const chip = field(root, 'status_label');
  if (!chip) return;
  chip.textContent = labelFor(STATUS_LABELS, status);
  chip.setAttribute('data-status', status);
}

/** Toast kind for an alert severity. */
export function toastKindFor(severity) {
  if (severity === 'critical') return 'error';
  if (severity === 'warning') return 'warning';
  return 'info';
}

/** Reads a number input; returns NaN when empty or invalid. */
export function numberValue(input) {
  const raw = String(input.value || '').trim();
  if (!raw) return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}
