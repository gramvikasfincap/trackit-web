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

  let assigned = 0; let visited = 0;
  for (const t of state.tasks.values()) {
    if (!ids.has(t.officer_id)) continue;
    assigned += 1;
    if (t.status === 'visited') visited += 1;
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
