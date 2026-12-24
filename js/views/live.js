// Live Customers & Tracking: officers (blue), branch managers (red) at their
// branch, customers (yellow), branches and today's geofences on one map.
// Everything updates from realtime pushes; nothing is polled.

import * as store from '../store.js';
import { state } from '../store.js';
import { $, clone, fill, field, show, debounce, frameBatch, showError, toast } from '../lib/dom.js';
import {
  createMap, whenReady, setGeoJson, addGeofenceLayers, setLayerVisible, set3D, fitTo,
  makeMarker, makePopup, animateMarker, cancelMarkerAnimation,
} from '../lib/map.js';
import { circleFeature, spreadAround, isLat, isLng } from '../lib/geo.js';
import {
  formatRelative, formatBattery, formatDistance, firstName, googleMapsUrl, labelFor,
  PLACE_TYPE_LABELS, STATUS_LABELS, ROLE_LABELS,
} from '../lib/format.js';
import { formatDateTime, formatTime } from '../lib/tz.js';
import { STATUS_ORDER } from '../lib/status.js';
import { go } from '../lib/router.js';
import { statusOf, taskCounts, distanceToday, setStatusChip } from './shared.js';

/** @typedef {'officer'|'manager'|'customer'|'branch'|'task'} Kind */
/** @typedef {{kind: Kind, id: string, marker: any, el: HTMLElement, popup: any, popupEl: HTMLElement, target: [number, number], onMap: boolean}} Entry */

const GEOFENCE_SOURCE = 'live-geofences';
const FENCE_SOURCE = 'live-fences';

let map = null;
let mapLoaded = false;
let visible = false;
let is3d = false;
let fitted = false;
let query = '';
/** @type {{kind: Kind, id: string}|null} */
let selected = null;
/** @type {Map<string, Entry>} */
const entries = new Map();
const listIds = new WeakMap();
const toggles = { officer: true, manager: true, customer: true, task: true, branch: true, fence: true };
let off = null;
const sync = frameBatch(syncAll);

const keyOf = (kind, id) => `${kind}:${id}`;

function matches(...values) {
  if (!query) return true;
  return values.some((v) => v && String(v).toLowerCase().includes(query));
}

function visibleBranchIds() {
  if (state.me.role !== 'admin') return new Set(state.me.branch_id ? [state.me.branch_id] : []);
  return new Set([...state.branches.keys()].filter((id) => store.inFilter(id)));
}

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

/**
 * Creates or updates one marker.
 * @param {Kind} kind
 * @param {string} id
 * @param {[number, number]} lngLat
 * @param {(el: HTMLElement) => void} paint fills the marker element
 * @param {string} popupTpl
 * @param {boolean} animate
 * @param {Set<string>} seen
 */
function upsert(kind, id, lngLat, paint, popupTpl, animate, seen) {
  const key = keyOf(kind, id);
  seen.add(key);
  let e = entries.get(key);
  if (!e) {
    const el = clone(`tpl-marker-${kind}`);
    const popupEl = clone(popupTpl);
    const marker = makeMarker(el, lngLat);
    const popup = makePopup(popupEl);
    popup.on('open', () => fillPopup(kind, id, popupEl));
    marker.setPopup(popup);
    el.addEventListener('click', () => select(kind, id, false));
    e = { kind, id, marker, el, popup, popupEl, target: lngLat, onMap: false };
    entries.set(key, e);
  } else if (e.target[0] !== lngLat[0] || e.target[1] !== lngLat[1]) {
    e.target = lngLat;
    if (animate && e.onMap) animateMarker(e.marker, lngLat, 1000);
    else e.marker.setLngLat(lngLat);
  }
  paint(e.el);
  e.el.classList.toggle('is-selected', Boolean(selected && selected.kind === kind && selected.id === id));
  const want = toggles[kind];
  if (want && !e.onMap) {
    e.marker.addTo(map);
    e.onMap = true;
  } else if (!want && e.onMap) {
    e.marker.remove();
    e.onMap = false;
  }
  if (e.popup.isOpen()) fillPopup(kind, id, e.popupEl);
}

function removeEntry(key) {
  const e = entries.get(key);
  if (!e) return;
  cancelMarkerAnimation(e.marker);
  e.popup.remove();
  e.marker.remove();
  entries.delete(key);
}

function clearMarkers() {
  for (const key of [...entries.keys()]) removeEntry(key);
}

function syncAll() {
  if (!map || !mapLoaded || !visible) return;
  const now = Date.now();
  const seen = new Set();
  const branchIds = visibleBranchIds();
  const counts = { officers: 0, managers: 0, customers: 0 };

  // Field officers
  const officers = store.fieldOfficers().filter((o) => matches(o.full_name, o.employee_code));
  for (const o of officers) {
    const live = state.live.get(o.id);
    if (!live || !isLat(live.lat) || !isLng(live.lng)) continue;
    counts.officers += 1;
    const st = statusOf(o.id, now);
    upsert('officer', o.id, [live.lng, live.lat], (el) => {
      el.setAttribute('data-status', st.status);
      el.classList.toggle('is-stale', st.stale);
      el.setAttribute('aria-label', `Field officer ${o.full_name}, ${labelFor(STATUS_LABELS, st.status)}`);
      fill(el, { label: { text: firstName(o.full_name) } });
    }, 'tpl-popup-officer', true, seen);
  }

  // Branches and their managers (managers sit around the branch office)
  for (const id of branchIds) {
    const b = state.branches.get(id);
    if (!b || !isLat(b.lat) || !isLng(b.lng)) continue;
    upsert('branch', b.id, [b.lng, b.lat], (el) => {
      el.setAttribute('aria-label', `Branch office ${b.name}`);
      fill(el, { label: { text: b.name } });
    }, 'tpl-popup-branch', false, seen);
    const managers = store.managersOf(b.id).filter((m) => matches(m.full_name));
    const spots = spreadAround(b.lat, b.lng, managers.length, 35);
    managers.forEach((m, i) => {
      counts.managers += 1;
      upsert('manager', m.id, spots[i], (el) => {
        el.setAttribute('aria-label', `Branch manager ${m.full_name}`);
        fill(el, { label: { text: firstName(m.full_name) } });
      }, 'tpl-popup-branch', false, seen);
    });
  }

  // Customers with a captured location
  for (const c of state.customers.values()) {
    if (!isLat(c.lat) || !isLng(c.lng) || c.lat === null || c.lng === null) continue;
    if (!store.inFilter(c.branch_id)) continue;
    if (!matches(c.name, c.village, c.phone)) continue;
    counts.customers += 1;
    upsert('customer', c.id, [c.lng, c.lat], (el) => {
      el.setAttribute('aria-label', `Customer ${c.name}`);
      fill(el, { label: { text: c.name } });
    }, 'tpl-popup-customer', false, seen);
  }

  // Today's tasks: geofence circles + centre markers
  const features = [];
  for (const t of state.tasks.values()) {
    if (!store.inFilter(t.branch_id)) continue;
    features.push(circleFeature(t.lat, t.lng, t.radius_m, { status: t.status, id: t.id }));
    upsert('task', t.id, [t.lng, t.lat], (el) => {
      el.setAttribute('data-status', t.status);
      el.setAttribute('aria-label', `Assigned place ${t.place_name}, ${labelFor(STATUS_LABELS, t.status)}`);
      fill(el, { label: { text: t.place_name } });
    }, 'tpl-popup-task', false, seen);
  }
  setGeoJson(map, GEOFENCE_SOURCE, { type: 'FeatureCollection', features });
  setLayerVisible(map, `${GEOFENCE_SOURCE}-fill`, toggles.task);
  setLayerVisible(map, `${GEOFENCE_SOURCE}-line`, toggles.task);

  // Fencing master: the areas staff must stay inside, and customer fences
  setGeoJson(map, FENCE_SOURCE, {
    type: 'FeatureCollection',
    features: [...state.fences.values()]
      .filter((f) => f.is_active && store.inFilter(f.branch_id))
      .map((f) => circleFeature(f.lat, f.lng, f.radius_m, { status: 'preview', id: f.id })),
  });
  setLayerVisible(map, `${FENCE_SOURCE}-fill`, toggles.fence);
  setLayerVisible(map, `${FENCE_SOURCE}-line`, toggles.fence);

  for (const key of [...entries.keys()]) if (!seen.has(key)) removeEntry(key);

  fill($('live-counts'), {
    officers: String(counts.officers),
    managers: String(counts.managers),
    customers: String(counts.customers),
  });

  renderList(officers, now);
  renderDetail(now);
}

// ---------------------------------------------------------------------------
// Side panel
// ---------------------------------------------------------------------------

function renderList(officers, now) {
  const rows = officers.map((o) => ({ o, st: statusOf(o.id, now), live: state.live.get(o.id) }))
    .sort((a, b) => (STATUS_ORDER[a.st.status] - STATUS_ORDER[b.st.status])
      || String(a.o.full_name).localeCompare(String(b.o.full_name)));
  const list = $('live-officer-list');
  list.replaceChildren(...rows.map(({ o, st, live }) => {
    const li = clone('tpl-live-officer-item');
    li.setAttribute('data-status', st.status);
    li.classList.toggle('is-stale', st.stale);
    const isSel = Boolean(selected && selected.kind === 'officer' && selected.id === o.id);
    li.classList.toggle('is-selected', isSel);
    const btn = li.querySelector('[data-action="select"]');
    if (btn) btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
    fill(li, {
      full_name: { text: o.full_name },
      last_seen: live && live.recorded_at ? formatRelative(live.recorded_at, now) : 'No location yet',
      battery: formatBattery(live ? live.battery_pct : null),
      fence_flag: { hidden: !(live && live.outside_fence && st.status !== 'off_duty') },
    });
    setStatusChip(li, st.status);
    listIds.set(li, o.id);
    return li;
  }));
  show($('live-empty'), rows.length === 0);
}

function rowOf(root, name) {
  const dd = field(root, name);
  return dd ? dd.parentElement : null;
}

function showRows(root, names) {
  for (const n of ['last_seen', 'battery', 'distance', 'tasks', 'phone']) {
    const row = rowOf(root, n);
    if (row) row.hidden = !names.includes(n);
  }
}

function renderDetail(now = Date.now()) {
  const box = $('live-detail');
  if (!selected) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const { kind, id } = selected;
  const card = clone('tpl-live-detail');
  card.setAttribute('data-type', kind);
  const chip = field(card, 'status_label');
  const replayBtn = card.querySelector('[data-action="open-replay"]');
  const gmaps = card.querySelector('[data-action="open-gmaps"]');
  let lat = null; let lng = null;

  if (kind === 'officer') {
    const o = state.profiles.get(id);
    if (!o) { selected = null; renderDetail(now); return; }
    const live = state.live.get(id);
    const st = statusOf(id, now);
    const c = taskCounts(id);
    setStatusChip(card, st.status);
    card.classList.toggle('is-stale', st.stale);
    fill(card, {
      title: { text: o.full_name },
      subtitle: { text: [o.employee_code, store.branchName(o.branch_id)].filter((s) => s && s !== '-').join(' · ') },
      last_seen: live && live.recorded_at ? `${formatRelative(live.recorded_at, now)} (${formatTime(live.recorded_at, store.tz())})` : null,
      battery: formatBattery(live ? live.battery_pct : null),
      distance: formatDistance(distanceToday(id)),
      tasks: `${c.visited} visited of ${c.assigned}`,
      phone: o.phone || null,
    });
    showRows(card, ['last_seen', 'battery', 'distance', 'tasks', 'phone']);
    if (live) { lat = live.lat; lng = live.lng; }
  } else if (kind === 'manager') {
    const m = state.profiles.get(id);
    if (!m) { selected = null; renderDetail(now); return; }
    const b = state.branches.get(m.branch_id);
    if (chip) chip.hidden = true;
    if (replayBtn) replayBtn.hidden = true;
    fill(card, {
      title: { text: m.full_name },
      subtitle: { text: `${labelFor(ROLE_LABELS, m.role)} · ${b ? b.name : '-'} (at branch office)` },
      phone: m.phone || null,
    });
    showRows(card, ['phone']);
    if (b) { lat = b.lat; lng = b.lng; }
  } else if (kind === 'customer') {
    const c = state.customers.get(id);
    if (!c) { selected = null; renderDetail(now); return; }
    if (chip) chip.hidden = true;
    if (replayBtn) replayBtn.hidden = true;
    const captured = c.location_captured_at ? `location captured ${formatDateTime(c.location_captured_at, store.tz())}` : 'location not captured';
    fill(card, {
      title: { text: c.name },
      subtitle: { text: [c.village, captured, c.created_by ? `by ${store.profileName(c.created_by)}` : ''].filter((s) => s && s !== 'by -').join(' · ') },
      phone: c.phone || null,
    });
    showRows(card, ['phone']);
    lat = c.lat; lng = c.lng;
  } else if (kind === 'branch') {
    const b = state.branches.get(id);
    if (!b) { selected = null; renderDetail(now); return; }
    if (chip) chip.hidden = true;
    if (replayBtn) replayBtn.hidden = true;
    const mgrs = store.managersOf(b.id).map((m) => m.full_name).join(', ');
    fill(card, {
      title: { text: b.name },
      subtitle: { text: [b.address, mgrs ? `Manager: ${mgrs}` : 'No manager'].filter(Boolean).join(' · ') },
    });
    showRows(card, []);
    lat = b.lat; lng = b.lng;
  } else if (kind === 'task') {
    const t = state.tasks.get(id);
    if (!t) { selected = null; renderDetail(now); return; }
    setStatusChip(card, t.status);
    const times = t.arrived_at ? `arrived ${formatTime(t.arrived_at, store.tz())}, left ${formatTime(t.left_at, store.tz())}` : 'not reached yet';
    fill(card, {
      title: { text: t.title },
      subtitle: { text: `${t.place_name} · ${labelFor(PLACE_TYPE_LABELS, t.place_type)} · ${t.radius_m} m · ${store.profileName(t.officer_id)} · ${times}` },
    });
    showRows(card, []);
    if (replayBtn) replayBtn.hidden = false;
    lat = t.lat; lng = t.lng;
  }
  if (gmaps) gmaps.setAttribute('href', googleMapsUrl(lat, lng));
  box.replaceChildren(card);
  box.hidden = false;
}

function fillPopup(kind, id, el) {
  const now = Date.now();
  if (kind === 'officer') {
    const o = state.profiles.get(id);
    const live = state.live.get(id);
    if (!o) return;
    fill(el, {
      full_name: { text: o.full_name },
      last_seen: live && live.recorded_at ? formatRelative(live.recorded_at, now) : null,
      battery: formatBattery(live ? live.battery_pct : null),
      distance: formatDistance(distanceToday(id)),
    });
    setStatusChip(el, statusOf(id, now).status);
  } else if (kind === 'customer') {
    const c = state.customers.get(id);
    if (!c) return;
    fill(el, {
      name: { text: c.name },
      village: c.village || null,
      phone: c.phone || null,
      captured_at: c.location_captured_at ? formatDateTime(c.location_captured_at, store.tz()) : null,
    });
    const a = el.querySelector('[data-action="open-gmaps"]');
    if (a) a.setAttribute('href', googleMapsUrl(c.lat, c.lng));
  } else if (kind === 'branch' || kind === 'manager') {
    const branchId = kind === 'branch' ? id : state.profiles.get(id)?.branch_id;
    const b = state.branches.get(branchId);
    if (!b) return;
    const mgrs = store.managersOf(b.id).map((m) => m.full_name).join(', ');
    fill(el, {
      name: { text: kind === 'manager' ? `${store.profileName(id)} (Branch manager)` : b.name },
      address: kind === 'manager' ? `${b.name}${b.address ? `, ${b.address}` : ''}` : (b.address || null),
      manager_name: mgrs || null,
    });
  } else if (kind === 'task') {
    const t = state.tasks.get(id);
    if (!t) return;
    el.setAttribute('data-status', t.status);
    fill(el, {
      title: { text: t.title },
      place_name: { text: t.place_name },
      place_type: labelFor(PLACE_TYPE_LABELS, t.place_type),
      radius_m: String(t.radius_m),
      arrived_at: t.arrived_at ? formatTime(t.arrived_at, store.tz()) : null,
      left_at: t.left_at ? formatTime(t.left_at, store.tz()) : null,
    });
    setStatusChip(el, t.status);
  }
}

// ---------------------------------------------------------------------------
// Selection and camera
// ---------------------------------------------------------------------------

function positionOf(kind, id) {
  const e = entries.get(keyOf(kind, id));
  return e ? e.target : null;
}

function flyTo(lngLat, zoom = 16) {
  if (!map || !lngLat) return;
  map.flyTo({ center: lngLat, zoom: Math.max(map.getZoom(), zoom), speed: 1.4 });
}

/**
 * @param {Kind} kind
 * @param {string} id
 * @param {boolean} fly
 */
function select(kind, id, fly) {
  selected = { kind, id };
  if (fly) {
    const pos = positionOf(kind, id);
    if (pos) flyTo(pos);
    else if (kind === 'officer') toast({ kind: 'info', title: 'No location yet', message: 'This officer has not sent a location.' });
  }
  sync();
}

function fitAll() {
  if (!map) return;
  const positions = [...entries.values()].filter((e) => e.onMap).map((e) => e.target);
  if (!fitTo(map, positions, { maxZoom: 15 })) {
    toast({ kind: 'info', title: 'Nothing on the map yet' });
  }
}

async function applyParams(params) {
  if (!params) return;
  if (params.customer) {
    await store.ensureCustomers();
    syncAll();
    const c = state.customers.get(params.customer);
    if (c && isLat(c.lat) && isLng(c.lng)) {
      fitted = true;
      selected = { kind: 'customer', id: c.id };
      flyTo([c.lng, c.lat], 17);
    } else {
      toast({ kind: 'info', title: 'This customer has no captured location yet' });
    }
  }
  if (params.officer) {
    syncAll();
    fitted = true;
    select('officer', params.officer, true);
  }
  const lat = Number(params.lat);
  const lng = Number(params.lng);
  if (params.lat && params.lng && isLat(lat) && isLng(lng)) {
    fitted = true;
    flyTo([lng, lat], 16);
  }
  sync();
}

export default {
  init() {
    map = createMap($('live-map'), { scale: true });
    whenReady(map).then(() => {
      addGeofenceLayers(map, FENCE_SOURCE);
      addGeofenceLayers(map, GEOFENCE_SOURCE);
      mapLoaded = true;
      sync();
    });

    for (const [id, kind] of [['layer-officers', 'officer'], ['layer-managers', 'manager'],
      ['layer-customers', 'customer'], ['layer-geofences', 'task'], ['layer-fences', 'fence']]) {
      const input = /** @type {HTMLInputElement} */ ($(id));
      toggles[kind] = input.checked;
      input.addEventListener('change', () => {
        toggles[kind] = input.checked;
        sync();
      });
    }

    const search = /** @type {HTMLInputElement} */ ($('live-search'));
    search.addEventListener('input', debounce(() => {
      query = search.value.trim().toLowerCase();
      sync();
    }, 150));

    $('live-fit').addEventListener('click', fitAll);

    const btn3d = $('live-3d-toggle');
    btn3d.addEventListener('click', () => {
      is3d = !is3d;
      btn3d.setAttribute('aria-pressed', is3d ? 'true' : 'false');
      set3D(map, is3d);
    });

    $('live-officer-list').addEventListener('click', (ev) => {
      const li = ev.target.closest('li');
      if (li && listIds.has(li)) select('officer', listIds.get(li), true);
    });

    $('live-detail').addEventListener('click', (ev) => {
      const el = ev.target.closest('[data-action]');
      if (!el || !selected) return;
      const action = el.getAttribute('data-action');
      if (action === 'close') {
        selected = null;
        sync();
      } else if (action === 'open-replay') {
        if (selected.kind === 'officer') go('replay', { officer: selected.id, date: state.today });
        if (selected.kind === 'task') {
          const t = state.tasks.get(selected.id);
          if (t) go('replay', { officer: t.officer_id, date: t.work_date });
        }
      }
    });

    // Replay button inside officer popups
    $('live-map').addEventListener('click', (ev) => {
      const el = ev.target.closest('[data-action="open-replay"]');
      if (!el) return;
      for (const e of entries.values()) {
        if (e.kind === 'officer' && e.popupEl.contains(el)) {
          go('replay', { officer: e.id, date: state.today });
          return;
        }
      }
    });
  },

  async show(params) {
    visible = true;
    store.ensureFences().catch(showError);
    off = store.onMany(['officer_live', 'duty_sessions', 'tasks', 'customers', 'profiles', 'branches', 'fences',
      'filter', 'tick', 'resync', 'day', 'settings'], sync);
    requestAnimationFrame(() => map && map.resize());
    const loading = $('live-loading');
    show(loading, true);
    try {
      await Promise.all([store.ensureLive(), store.ensureCustomers(), whenReady(map)]);
    } catch (err) {
      showError(err);
    } finally {
      show(loading, false);
    }
    if (!visible) return;
    map.resize();
    syncAll();
    const hasTarget = params && (params.customer || params.officer || params.lat);
    if (hasTarget) {
      await applyParams(params);
    } else if (!fitted) {
      fitted = true;
      const positions = [...entries.values()].filter((e) => e.onMap && e.kind !== 'task').map((e) => e.target);
      fitTo(map, positions, { maxZoom: 13, animate: false });
    }
  },

  hide() {
    visible = false;
    if (off) off();
    off = null;
    sync.cancel();
    clearMarkers();
  },
};
