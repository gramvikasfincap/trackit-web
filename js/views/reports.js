// End-of-day report per field officer: generate, view details, CSV, print.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must, fetchAll } from '../lib/supabase.js';
import { $, clone, fill, field, show, onAction, withBusy, toast, showError, openDialog } from '../lib/dom.js';
import { formatTime, formatShortDate, isDateString } from '../lib/tz.js';
import {
  formatDuration, formatDistance, formatKm, efficiencySeverity, breakMessage, labelFor,
  FLAG_LABELS, FLAG_SEVERITY, PLACE_TYPE_LABELS, STATUS_LABELS, BREAK_KIND_LABELS, VISIT_KIND_LABELS,
} from '../lib/format.js';
import { toCsv } from '../lib/csv.js';

/** @type {any[]} */
let reports = [];
let reportDate = '';
let loadSeq = 0;
let off = null;
const rowIds = new WeakMap();

const minutes = (s) => Math.round((Number(s) || 0) / 60);

// Gatherings and fake GPS are reported to the Admin only, so a Branch
// Manager's report shows neither the counts nor the flags.
const ADMIN_ONLY_FLAGS = new Set(['gathering', 'mock_location']);
const isAdmin = () => state.me?.role === 'admin';
const shownFlags = (flags) => (Array.isArray(flags) ? flags : [])
  .filter((f) => isAdmin() || !ADMIN_ONLY_FLAGS.has(f));

function visibleReports() {
  return reports
    .filter((r) => store.inFilter(r.branch_id))
    .sort((a, b) => store.profileName(a.officer_id).localeCompare(store.profileName(b.officer_id)));
}

function excessSeverity(r) {
  if (!r.excess_break_seconds) return 'info';
  return r.excess_break_seconds >= 3600 ? 'critical' : 'warning';
}

function renderFlags(container, flags) {
  container.replaceChildren(...shownFlags(flags).map((flag) => {
    const li = clone('tpl-flag-chip');
    li.setAttribute('data-kind', flag);
    li.setAttribute('data-severity', FLAG_SEVERITY[flag] || 'info');
    li.textContent = labelFor(FLAG_LABELS, flag);
    return li;
  }));
}

function render() {
  const rows = visibleReports();
  $('reports-body-rows').replaceChildren(...rows.map((r) => {
    const tr = clone('tpl-report-row');
    fill(tr, {
      officer_name: { text: store.profileName(r.officer_id) },
      branch_name: { text: store.branchName(r.branch_id) },
      centers_visited: String(r.centers_visited),
      villages_visited: String(r.villages_visited),
      places: `${r.tasks_visited} / ${r.tasks_assigned}`,
      distance: formatDistance(r.total_distance_m),
      time_at_locations: formatDuration(r.time_at_locations_seconds),
      travel_time: formatDuration(r.travel_seconds),
      declared_break: formatDuration(r.declared_break_seconds),
      detected_idle: formatDuration(r.unexplained_idle_seconds),
      total_break: formatDuration(r.total_break_seconds),
      excess_break: { text: formatDuration(r.excess_break_seconds), attrs: { 'data-severity': excessSeverity(r) } },
      location_off_count: String(r.location_off_count),
      gathering_count: isAdmin() ? String(r.gathering_count) : '',
      efficiency_score: String(r.efficiency_score),
    });
    const gatherCell = field(tr, 'gathering_count');
    if (gatherCell) gatherCell.hidden = !isAdmin();
    const meter = field(tr, 'efficiency_meter');
    if (meter) {
      meter.value = r.efficiency_score;
      meter.textContent = String(r.efficiency_score);
      if (meter.parentElement) meter.parentElement.setAttribute('data-severity', efficiencySeverity(r.efficiency_score));
    }
    renderFlags(field(tr, 'flags'), r.flags);
    rowIds.set(tr, r.id);
    return tr;
  }));
  show($('reports-empty'), rows.length === 0);

  const sum = (k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const withDuty = rows.filter((r) => r.duty_started_at);
  const avg = withDuty.length ? Math.round(withDuty.reduce((s, r) => s + r.efficiency_score, 0) / withDuty.length) : 0;
  fill($('reports-summary'), {
    officers: String(rows.length),
    centers_visited: String(sum('centers_visited')),
    villages_visited: String(sum('villages_visited')),
    tasks_visited: String(sum('tasks_visited')),
    tasks_assigned: String(sum('tasks_assigned')),
    distance_km: formatKm(sum('total_distance_m')),
    excess_break: formatDuration(sum('excess_break_seconds')),
    efficiency: String(avg),
  });
  /** @type {HTMLButtonElement} */ ($('reports-export')).disabled = rows.length === 0;
}

async function load() {
  const my = ++loadSeq;
  show($('reports-loading'), true);
  try {
    const rows = await fetchAll(() => supabase.from('daily_reports').select('*')
      .eq('work_date', reportDate).order('officer_id'), 'Loading the report');
    if (my !== loadSeq) return;
    reports = rows;
    render();
  } finally {
    if (my === loadSeq) show($('reports-loading'), false);
  }
}

async function generate() {
  const dateInput = /** @type {HTMLInputElement} */ ($('reports-date'));
  if (!isDateString(dateInput.value)) {
    toast({ kind: 'warning', title: 'Choose a date first' });
    return;
  }
  reportDate = dateInput.value;
  const n = await must(supabase.rpc('generate_daily_reports', { p_date: reportDate }), 'Generating the report');
  await load();
  toast({ kind: 'success', title: 'Report ready', message: `${n || 0} officer report${n === 1 ? '' : 's'} built for ${formatShortDate(reportDate)}.` });
}

function openDetail(r) {
  const tz = store.tz();
  const dlg = $('dlg-report');
  const d = r.details || {};
  fill(dlg, {
    officer_name: { text: store.profileName(r.officer_id) },
    work_date: { text: formatShortDate(r.work_date) },
    branch_name: { text: store.branchName(r.branch_id) },
    efficiency_score: { text: `Efficiency ${r.efficiency_score}/100`, attrs: { 'data-severity': efficiencySeverity(r.efficiency_score) } },
    duty_time: formatDuration(r.duty_seconds),
    distance_km: formatDistance(r.total_distance_m),
    places: `${r.tasks_visited} / ${r.tasks_assigned}`,
    centers_villages: `${r.centers_visited} / ${r.villages_visited}`,
    time_at_locations: formatDuration(r.time_at_locations_seconds),
    travel_time: formatDuration(r.travel_seconds),
  });

  const callout = $('report-break-callout');
  const allowed = d.allowed_break_minutes ?? state.settings.allowed_break_minutes;
  callout.hidden = !(r.excess_break_seconds > 0);
  fill(callout, { break_message: { text: breakMessage(r.total_break_seconds, allowed, r.excess_break_seconds) } });

  const places = Array.isArray(d.places) ? d.places : [];
  $('report-places-body').replaceChildren(...places.map((p) => {
    const tr = clone('tpl-report-place-row');
    tr.setAttribute('data-status', p.status);
    fill(tr, {
      name: { text: p.title && p.title !== p.name ? `${p.name} (${p.title})` : p.name },
      type_label: { text: labelFor(PLACE_TYPE_LABELS, p.type), attrs: { 'data-type': p.type } },
      status_label: { text: labelFor(STATUS_LABELS, p.status), attrs: { 'data-status': p.status } },
      arrived_at: p.arrived_at ? formatTime(p.arrived_at, tz) : null,
      left_at: p.left_at ? formatTime(p.left_at, tz) : null,
      time_spent: p.dwell_seconds ? formatDuration(p.dwell_seconds) : null,
      distance_from_branch: p.distance_from_branch_m !== null && p.distance_from_branch_m !== undefined
        ? formatDistance(Number(p.distance_from_branch_m)) : null,
    });
    return tr;
  }));
  show($('report-places-empty'), places.length === 0);

  const breaks = Array.isArray(d.breaks) ? d.breaks : [];
  $('report-breaks-body').replaceChildren(...breaks.map((b) => {
    const tr = clone('tpl-report-break-row');
    tr.setAttribute('data-kind', b.kind);
    fill(tr, {
      kind_label: { text: labelFor(BREAK_KIND_LABELS, b.kind), attrs: { 'data-kind': b.kind } },
      started_at: formatTime(b.started_at, tz),
      ended_at: b.ended_at ? formatTime(b.ended_at, tz) : null,
      minutes: String(minutes(b.seconds)),
    });
    return tr;
  }));
  show($('report-breaks-empty'), breaks.length === 0);

  const visits = Array.isArray(d.visits) ? d.visits : [];
  $('report-visits-list').replaceChildren(...visits.map((v) => {
    const li = clone('tpl-report-visit-item');
    li.setAttribute('data-kind', v.kind);
    const g = v.inside_geofence === true ? ['Inside', 'visited'] : v.inside_geofence === false ? ['Outside', 'missed'] : ['Not applicable', 'pending'];
    fill(li, {
      person_name: { text: v.person_name },
      kind_label: { text: labelFor(VISIT_KIND_LABELS, v.kind) },
      created_at: { text: formatTime(v.created_at, tz), datetime: v.created_at },
      distance_from_branch: { text: v.distance_from_branch_m !== null && v.distance_from_branch_m !== undefined ? `${formatDistance(Number(v.distance_from_branch_m))} from branch` : '' },
      geofence_label: { text: g[0], attrs: { 'data-status': g[1] } },
    });
    return li;
  }));
  show($('report-visits-empty'), visits.length === 0);

  const qs = new URLSearchParams({ officer: r.officer_id, date: r.work_date }).toString();
  $('report-open-replay').setAttribute('href', `#replay?${qs}`);
  openDialog(dlg);
}

function exportCsv() {
  const rows = visibleReports();
  if (!rows.length) return;
  const headers = ['Officer', 'Employee code', 'Branch', 'Date', 'Centers visited', 'Villages visited',
    'Places visited', 'Places assigned', 'Distance (km)', 'Duty (min)', 'Time at locations (min)', 'Travel + office time (min)',
    'Declared break (min)', 'Detected idle (min)', 'Total break (min)', 'Over allowed (min)',
    'Location off', ...(isAdmin() ? ['Gatherings', 'Fake GPS'] : []),
    'Visits logged', 'Customers captured', 'Efficiency', 'Flags'];
  const data = rows.map((r) => [
    store.profileName(r.officer_id),
    state.profiles.get(r.officer_id)?.employee_code || '',
    store.branchName(r.branch_id),
    r.work_date,
    r.centers_visited, r.villages_visited, r.tasks_visited, r.tasks_assigned,
    Number(((Number(r.total_distance_m) || 0) / 1000).toFixed(2)),
    minutes(r.duty_seconds), minutes(r.time_at_locations_seconds), minutes(r.travel_seconds),
    minutes(r.declared_break_seconds), minutes(r.unexplained_idle_seconds), minutes(r.total_break_seconds),
    minutes(r.excess_break_seconds),
    r.location_off_count, ...(isAdmin() ? [r.gathering_count, r.mock_location_count] : []),
    r.visits_count, r.customers_captured,
    r.efficiency_score,
    shownFlags(r.flags).map((f) => labelFor(FLAG_LABELS, f)).join('; '),
  ]);
  const csv = toCsv(headers, data, { bom: true });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `trackit-report-${reportDate}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export default {
  init() {
    const dateInput = /** @type {HTMLInputElement} */ ($('reports-date'));
    dateInput.value = state.today;
    reportDate = state.today;
    dateInput.addEventListener('change', () => {
      if (!isDateString(dateInput.value)) return;
      reportDate = dateInput.value;
      load().catch(showError);
    });
    $('reports-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('reports-generate')), generate).catch(showError);
    });
    $('reports-export').addEventListener('click', () => {
      try {
        exportCsv();
      } catch (err) {
        showError(err);
      }
    });
    $('reports-print').addEventListener('click', () => window.print());
    onAction($('reports-body-rows'), (action, el) => {
      if (action !== 'details') return;
      const r = reports.find((x) => x.id === rowIds.get(el.closest('tr')));
      if (r) openDetail(r);
    });
    $('report-open-replay').addEventListener('click', () => {
      /** @type {HTMLDialogElement} */ ($('dlg-report')).close();
    });
  },

  async show(params) {
    off = store.onMany(['filter', 'profiles', 'branches'], render);
    if (params && params.date && isDateString(params.date)) {
      reportDate = params.date;
      /** @type {HTMLInputElement} */ ($('reports-date')).value = params.date;
    }
    await load();
  },

  hide() {
    if (off) off();
    off = null;
  },
};
