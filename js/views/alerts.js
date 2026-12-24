// Alerts: list with filters, mark read / mark all read, view on map.
// Row level security already hides admin-only alerts from branch managers.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must } from '../lib/supabase.js';
import { $, clone, fill, show, onAction, withBusy, frameBatch, toast, showError } from '../lib/dom.js';
import { formatDateTime } from '../lib/tz.js';
import { labelFor, ALERT_TYPE_LABELS, SEVERITY_LABELS, AUDIENCE_LABELS } from '../lib/format.js';
import { isLat, isLng } from '../lib/geo.js';
import { go } from '../lib/router.js';

const MAX_RENDER = 300;

let off = null;
const cardIds = new WeakMap();
const render = frameBatch(renderList);

function filters() {
  return {
    type: /** @type {HTMLSelectElement} */ ($('alerts-type')).value,
    status: /** @type {HTMLSelectElement} */ ($('alerts-status')).value,
  };
}

function visibleAlerts() {
  const { type, status } = filters();
  return [...state.alerts.values()]
    .filter((a) => store.inFilter(store.alertBranch(a)))
    .filter((a) => !type || a.type === type)
    .filter((a) => status === 'all' || !a.read_at)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

function renderList() {
  const tz = store.tz();
  const list = visibleAlerts();
  $('alerts-list').replaceChildren(...list.slice(0, MAX_RENDER).map((a) => {
    const li = clone('tpl-alert-card');
    li.setAttribute('data-severity', a.severity);
    li.setAttribute('data-type', a.type);
    li.classList.toggle('is-active', !a.read_at);
    fill(li, {
      severity_label: { text: labelFor(SEVERITY_LABELS, a.severity), attrs: { 'data-severity': a.severity } },
      type_label: { text: labelFor(ALERT_TYPE_LABELS, a.type), attrs: { 'data-type': a.type } },
      audience_label: { text: labelFor(AUDIENCE_LABELS, a.audience) },
      resolved_label: { hidden: !a.resolved_at },
      created_at: { text: formatDateTime(a.created_at, tz), datetime: a.created_at },
      title: { text: a.title },
      message: { text: a.message },
      officer_name: store.alertPeople(a),
    });
    const audience = li.querySelector('[data-field="audience_label"]');
    if (audience) audience.hidden = state.me.role !== 'admin';
    const markBtn = li.querySelector('[data-action="mark-read"]');
    if (markBtn) markBtn.hidden = Boolean(a.read_at);
    const mapBtn = li.querySelector('[data-action="view-map"]');
    if (mapBtn) mapBtn.hidden = !((isLat(a.lat) && isLng(a.lng) && a.lat !== null) || a.officer_id);
    cardIds.set(li, a.id);
    return li;
  }));
  show($('alerts-empty'), list.length === 0);
  /** @type {HTMLButtonElement} */ ($('alerts-mark-all')).disabled = !list.some((a) => !a.read_at);
}

async function markRead(id) {
  const at = new Date().toISOString();
  await must(supabase.from('alerts').update({ read_at: at }).eq('id', id), 'Marking the alert read');
  store.markAlertsReadLocal([id], at);
}

async function markAllRead() {
  const { type } = filters();
  const ids = visibleAlerts().filter((a) => !a.read_at).map((a) => a.id);
  if (!ids.length) return;
  const at = new Date().toISOString();
  let q = supabase.from('alerts').update({ read_at: at }).is('read_at', null);
  if (type) q = q.eq('type', type);
  if (state.branchFilter) q = q.eq('branch_id', state.branchFilter);
  await must(q, 'Marking alerts read');
  store.markAlertsReadLocal(ids, at);
  toast({ kind: 'success', title: `Marked ${ids.length} alert${ids.length === 1 ? '' : 's'} read` });
}

export default {
  init() {
    $('alerts-filter-form').addEventListener('submit', (ev) => ev.preventDefault());
    $('alerts-type').addEventListener('change', render);
    $('alerts-status').addEventListener('change', render);
    $('alerts-mark-all').addEventListener('click', (ev) => {
      withBusy(/** @type {HTMLButtonElement} */ (ev.currentTarget), markAllRead).catch(showError);
    });
    onAction($('alerts-list'), async (action, el) => {
      const id = cardIds.get(el.closest('li'));
      const a = id ? state.alerts.get(id) : null;
      if (!a) return;
      if (action === 'mark-read') await withBusy(/** @type {HTMLButtonElement} */ (el), () => markRead(a.id));
      if (action === 'view-map') {
        const hasPoint = isLat(a.lat) && isLng(a.lng) && a.lat !== null;
        go('live', {
          officer: a.officer_id || undefined,
          lat: hasPoint ? a.lat : undefined,
          lng: hasPoint ? a.lng : undefined,
        });
      }
    });
  },

  async show(params) {
    off = store.onMany(['alerts', 'filter', 'profiles', 'resync'], render);
    if (params && params.type) /** @type {HTMLSelectElement} */ ($('alerts-type')).value = params.type;
    const loading = $('alerts-loading');
    show(loading, !store.isLoaded('alerts'));
    try {
      await store.ensureAlerts();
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
