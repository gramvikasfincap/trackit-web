// Dashboard: today's KPIs, officers table and latest alerts, all kept live
// by the realtime store.

import * as store from '../store.js';
import { state } from '../store.js';
import { $, clone, fill, field, show, onAction, frameBatch, showError } from '../lib/dom.js';
import { formatDistance, formatKm, formatRelative, formatBattery, batterySeverity } from '../lib/format.js';
import { formatLongDate, formatDateTime } from '../lib/tz.js';
import { STATUS_ORDER } from '../lib/status.js';
import { go } from '../lib/router.js';
import { statusOf, taskCounts, distanceToday, setStatusChip } from './shared.js';

let off = null;
const rowIds = new WeakMap();
const render = frameBatch(renderAll);

const RING_LENGTH = 2 * Math.PI * 52; // circumference of the progress ring (r = 52)
const MAX_BARS = 6;
const MAX_HIGHLIGHTS = 6;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "A", "A and B", "A, B and 2 more". */
function nameList(names) {
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

/** Ring, legend and the two lists under the KPI cards. */
function renderInsights(rows, counts, openAlerts) {
  const { assigned, visited, missed } = counts;
  const pending = Math.max(assigned - visited - missed, 0);
  const pct = assigned ? Math.round((visited / assigned) * 100) : 0;
  $('dash-ring-value').setAttribute('stroke-dasharray',
    `${((RING_LENGTH * pct) / 100).toFixed(1)} ${RING_LENGTH.toFixed(1)}`);
  $('dash-ring-pct').textContent = `${pct}%`;
  $('dash-ring').setAttribute('aria-label', `${pct}% of assigned places visited (${visited} of ${assigned})`);
  fill($('dash-progress-legend'), {
    legend_visited: String(visited),
    legend_pending: String(pending),
    legend_missed: String(missed),
  });

  const travelled = rows.filter((r) => r.d > 0).sort((a, b) => b.d - a.d);
  const top = travelled.length ? travelled[0].d : 0;
  $('dash-distance-list').replaceChildren(...travelled.slice(0, MAX_BARS).map((r) => {
    const li = clone('tpl-dash-bar');
    const km = `${formatKm(r.d)} km`;
    fill(li, {
      name: { text: r.o.full_name },
      value: { text: km },
      bar: { value: Math.max(Math.round((r.d / top) * 100), 2), attrs: { 'aria-label': `${r.o.full_name}: ${km}` } },
    });
    return li;
  }));
  show($('dash-distance-empty'), travelled.length === 0);

  /** @type {{severity: string, text: string}[]} */
  const notes = [];
  const names = (list) => nameList(list.map((r) => r.o.full_name));
  const off = rows.filter((r) => r.st.status === 'location_off');
  const lost = rows.filter((r) => r.st.status === 'signal_lost');
  const onBreak = rows.filter((r) => r.st.status === 'on_break');
  const notStarted = rows.filter((r) => r.st.status === 'off_duty');
  const done = rows.filter((r) => r.counts.assigned > 0 && r.counts.visited === r.counts.assigned);
  const noPlaces = rows.filter((r) => r.counts.assigned === 0);

  const outside = rows.filter((r) => r.live && r.live.outside_fence && r.st.status !== 'off_duty');
  if (outside.length) {
    notes.push({ severity: 'critical', text: `${names(outside)} ${outside.length === 1 ? 'is' : 'are'} outside the allowed area (fence crossed).` });
  }
  if (off.length) notes.push({ severity: 'critical', text: `Location is turned off for ${names(off)}.` });
  if (lost.length) notes.push({ severity: 'warning', text: `No location is coming from ${names(lost)}. Check the phone or network.` });
  if (openAlerts) notes.push({ severity: 'warning', text: `${plural(openAlerts, 'alert needs', 'alerts need')} attention.` });
  if (assigned && pending === 0 && missed === 0) {
    notes.push({ severity: 'ok', text: `All ${assigned} assigned places have been visited.` });
  } else if (pending) {
    notes.push({ severity: 'info', text: `${pending} of ${plural(assigned, 'assigned place is', 'assigned places are')} still to be visited.` });
  }
  if (done.length && pending) notes.push({ severity: 'ok', text: `${names(done)} finished every assigned place.` });
  if (travelled.length > 1) notes.push({ severity: 'info', text: `${travelled[0].o.full_name} has covered the most distance: ${formatKm(top)} km.` });
  if (noPlaces.length && rows.length) notes.push({ severity: 'warning', text: `No places are assigned today for ${names(noPlaces)}.` });
  if (onBreak.length) notes.push({ severity: 'info', text: `${plural(onBreak.length, 'officer is', 'officers are')} on a break right now.` });
  if (notStarted.length && rows.length) notes.push({ severity: 'info', text: `${plural(notStarted.length, 'officer has', 'officers have')} not started duty.` });

  $('dash-highlights-list').replaceChildren(...notes.slice(0, MAX_HIGHLIGHTS).map((n) => {
    const li = clone('tpl-dash-highlight');
    li.setAttribute('data-severity', n.severity);
    fill(li, { text: { text: n.text } });
    return li;
  }));
  show($('dash-highlights-empty'), notes.length === 0);
}

function renderAll() {
  const now = Date.now();
  const officers = store.fieldOfficers();
  const ids = new Set(officers.map((o) => o.id));

  let onDuty = 0; let onBreak = 0; let locOff = 0; let lost = 0; let distance = 0;
  const rows = officers.map((o) => {
    const st = statusOf(o.id, now);
    if (st.status !== 'off_duty') onDuty += 1;
    if (st.status === 'on_break') onBreak += 1;
    if (st.status === 'location_off') locOff += 1;
    if (st.status === 'signal_lost') lost += 1;
    const d = distanceToday(o.id);
    distance += d;
    return { o, st, d, counts: taskCounts(o.id), live: state.live.get(o.id) };
  });

  let assigned = 0; let visited = 0; let missed = 0;
  for (const t of state.tasks.values()) {
    if (!ids.has(t.officer_id)) continue;
    assigned += 1;
    if (t.status === 'visited') visited += 1;
    if (t.status === 'missed') missed += 1;
  }

  const alerts = [...state.alerts.values()]
    .filter((a) => store.inFilter(store.alertBranch(a)))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const open = alerts.filter((a) => !a.resolved_at && !a.read_at).length;

  const problems = [];
  if (locOff) problems.push(`${locOff} location off`);
  if (lost) problems.push(`${lost} signal lost`);

  fill($('dashboard-kpis'), {
    on_duty: String(onDuty),
    on_duty_hint: `of ${officers.length} field officer${officers.length === 1 ? '' : 's'}`,
    on_break: String(onBreak),
    problem: String(locOff + lost),
    problem_hint: problems.length ? problems.join(', ') : 'All good',
    visited: String(visited),
    assigned: String(assigned),
    distance_km: formatKm(distance),
    open_alerts: String(open),
  });
  const problemCard = $('dashboard-kpis').querySelector('[data-kpi="problem"]');
  if (problemCard) problemCard.classList.toggle('is-empty', locOff + lost === 0);

  renderInsights(rows, { assigned, visited, missed }, open);

  const dateEl = $('dashboard-date');
  if (dateEl) dateEl.textContent = `Live numbers for ${formatLongDate(state.today)}.`;

  rows.sort((a, b) => (STATUS_ORDER[a.st.status] - STATUS_ORDER[b.st.status])
    || String(a.o.full_name).localeCompare(String(b.o.full_name)));
  const body = $('dash-officers-body');
  body.replaceChildren(...rows.map(({ o, st, d, counts, live }) => {
    const tr = clone('tpl-officer-row');
    tr.setAttribute('data-status', st.status);
    tr.classList.toggle('is-stale', st.stale);
    fill(tr, {
      full_name: { text: o.full_name },
      employee_code: { text: o.employee_code || '' },
      branch_name: store.branchName(o.branch_id),
      last_seen: live && live.recorded_at ? formatRelative(live.recorded_at, now) : null,
      battery: formatBattery(live ? live.battery_pct : null),
      distance: formatDistance(d),
      tasks: `${counts.visited} / ${counts.assigned}`,
      fence_flag: { hidden: !(live && live.outside_fence && st.status !== 'off_duty') },
    });
    const bat = field(tr, 'battery');
    const sev = batterySeverity(live ? live.battery_pct : null);
    if (bat) {
      if (sev) bat.setAttribute('data-severity', sev); else bat.removeAttribute('data-severity');
    }
    setStatusChip(tr, st.status);
    rowIds.set(tr, o.id);
    return tr;
  }));
  show($('dash-officers-empty'), rows.length === 0);

  const list = $('dash-alerts-list');
  list.replaceChildren(...alerts.slice(0, 8).map((a) => {
    const li = clone('tpl-alert-item');
    li.setAttribute('data-severity', a.severity);
    li.setAttribute('data-type', a.type);
    li.classList.toggle('is-success', Boolean(a.resolved_at));
    fill(li, {
      title: { text: a.title },
      officer_name: store.alertPeople(a),
      created_at: { text: formatDateTime(a.created_at, store.tz()), datetime: a.created_at },
    });
    return li;
  }));
  show($('dash-alerts-empty'), alerts.length === 0);
}

export default {
  init() {
    onAction($('dash-officers-body'), (action, el) => {
      const tr = el.closest('tr');
      const id = tr ? rowIds.get(tr) : null;
      if (!id) return;
      if (action === 'open-live') go('live', { officer: id });
      if (action === 'open-replay') go('replay', { officer: id, date: state.today });
    });
  },

  async show() {
    off = store.onMany(['officer_live', 'duty_sessions', 'tasks', 'alerts', 'profiles', 'branches',
      'filter', 'tick', 'resync', 'day', 'settings'], render);
    const loading = $('dashboard-loading');
    show(loading, !store.isLoaded('live'));
    try {
      await Promise.all([store.ensureLive(), store.ensureAlerts()]);
    } catch (err) {
      showError(err);
    } finally {
      show(loading, false);
    }
    render();
  },

  hide() {
    if (off) off();
    off = null;
    render.cancel();
  },
};
