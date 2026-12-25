// Daily Tasks & Geofencing: the places a field officer must visit on a day.
// A point is set by place search, a pasted Google Maps link / coordinates,
// or by clicking the map / dragging the pin.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must, fetchAll } from '../lib/supabase.js';
import {
  $, clone, fill, show, fillSelect, onAction, withBusy, setBusy, setFormError, markInvalid, clearInvalid,
  confirmDialog, toast, showError, frameBatch,
} from '../lib/dom.js';
import {
  createMap, whenReady, setGeoJson, addGeofenceLayers, makeMarker, emptyCollection, fitTo,
} from '../lib/map.js';
import { circleFeature, haversine, isLat, isLng } from '../lib/geo.js';
import { parseMapsInput, looksLikeUrl } from '../lib/mapslink.js';
import { createPlaceSearch } from '../lib/placesearch.js';
import { addDays, formatTime, isDateString, formatShortDate } from '../lib/tz.js';
import { formatDuration, googleMapsUrl, labelFor, PLACE_TYPE_LABELS, STATUS_LABELS } from '../lib/format.js';
import { errorMessage } from '../lib/errors.js';
import { officerOptions, numberValue } from './shared.js';

const PREVIEW = 'task-preview';
const OTHERS = 'task-others';

let map = null;
let pin = null;
let pinOnMap = false;
let search = null;
/** @type {any[]} */
let tasks = [];
let officerId = '';
let date = '';
let editingId = '';
let mapsUrl = null;
let loadSeq = 0;
let off = null;
const rowIds = new WeakMap();
const renderTable = frameBatch(renderRows);

const f = {
  form: () => /** @type {HTMLFormElement} */ ($('task-form')),
  id: () => /** @type {HTMLInputElement} */ ($('task-id')),
  title: () => /** @type {HTMLInputElement} */ ($('task-title')),
  type: () => /** @type {HTMLSelectElement} */ ($('task-type')),
  place: () => /** @type {HTMLInputElement} */ ($('task-place-name')),
  link: () => /** @type {HTMLInputElement} */ ($('task-maps-url')),
  lat: () => /** @type {HTMLInputElement} */ ($('task-lat')),
  lng: () => /** @type {HTMLInputElement} */ ($('task-lng')),
  radius: () => /** @type {HTMLInputElement} */ ($('task-radius')),
  notes: () => /** @type {HTMLTextAreaElement} */ ($('task-notes')),
};

function defaultRadius() {
  return Number(state.settings.default_geofence_radius_m) || 60;
}

function sortTasks() {
  tasks.sort((a, b) => (a.sequence - b.sequence) || String(a.created_at).localeCompare(String(b.created_at)));
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

function renderRows() {
  sortTasks();
  const tz = store.tz();
  $('tasks-body').replaceChildren(...tasks.map((t) => {
    const tr = clone('tpl-task-row');
    tr.setAttribute('data-status', t.status);
    tr.classList.toggle('is-selected', t.id === editingId);
    fill(tr, {
      sequence: String(t.sequence),
      title: { text: t.title },
      place_name: { text: t.place_name },
      place_type: { text: labelFor(PLACE_TYPE_LABELS, t.place_type), attrs: { 'data-type': t.place_type } },
      radius_m: String(t.radius_m),
      status_label: { text: labelFor(STATUS_LABELS, t.status), attrs: { 'data-status': t.status } },
      arrived_at: t.arrived_at ? formatTime(t.arrived_at, tz) : null,
      left_at: t.left_at ? formatTime(t.left_at, tz) : null,
      time_spent: t.dwell_seconds ? formatDuration(t.dwell_seconds) : null,
    });
    rowIds.set(tr, t.id);
    return tr;
  }));
  show($('tasks-empty'), Boolean(officerId) && tasks.length === 0);
  updateOthers();
}

// ---------------------------------------------------------------------------
// Map preview
// ---------------------------------------------------------------------------

function currentPoint() {
  const lat = numberValue(f.lat());
  const lng = numberValue(f.lng());
  return isLat(lat) && isLng(lng) ? { lat, lng } : null;
}

function currentRadius() {
  const r = numberValue(f.radius());
  return Number.isFinite(r) && r >= 20 && r <= 60000 ? r : null;
}

function updatePreview() {
  const p = currentPoint();
  const r = currentRadius() || defaultRadius();
  const link = $('task-open-gmaps');
  link.setAttribute('href', p ? googleMapsUrl(p.lat, p.lng) : 'https://www.google.com/maps');
  if (!map || !map.getSource(PREVIEW)) return;
  if (!p) {
    setGeoJson(map, PREVIEW, emptyCollection());
    if (pin && pinOnMap) pin.remove();
    pinOnMap = false;
    return;
  }
  setGeoJson(map, PREVIEW, { type: 'FeatureCollection', features: [circleFeature(p.lat, p.lng, r, { status: 'preview' })] });
  if (!pin) {
    const el = clone('tpl-marker-task');
    el.setAttribute('aria-label', 'Selected point. Drag to move.');
    pin = makeMarker(el, [p.lng, p.lat], { draggable: true });
    pin.on('dragend', () => {
      const ll = pin.getLngLat();
      setPoint(ll.lat, ll.lng, false);
    });
  }
  const label = f.place().value.trim();
  const lbl = pin.getElement().querySelector('[data-field="label"]');
  if (lbl) lbl.textContent = label;
  pin.setLngLat([p.lng, p.lat]);
  if (!pinOnMap) {
    pin.addTo(map);
    pinOnMap = true;
  }
}

function updateOthers() {
  if (!map || !map.getSource(OTHERS)) return;
  setGeoJson(map, OTHERS, {
    type: 'FeatureCollection',
    features: tasks.filter((t) => t.id !== editingId).map((t) => circleFeature(t.lat, t.lng, t.radius_m, { status: t.status })),
  });
}

/**
 * Sets the point in the inputs and the map.
 * @param {number} lat
 * @param {number} lng
 * @param {boolean} fly
 */
function setPoint(lat, lng, fly) {
  f.lat().value = lat.toFixed(6);
  f.lng().value = lng.toFixed(6);
  markInvalid(f.lat(), false);
  markInvalid(f.lng(), false);
  updatePreview();
  if (fly && map) map.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 16) });
}

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

function setControlsEnabled() {
  const ok = Boolean(officerId) && isDateString(date);
  /** @type {HTMLButtonElement} */ ($('task-add')).disabled = !ok;
  /** @type {HTMLButtonElement} */ ($('tasks-copy-yesterday')).disabled = !ok;
  /** @type {HTMLButtonElement} */ ($('task-save')).disabled = !ok;
}

function resetForm() {
  const form = f.form();
  form.reset();
  clearInvalid(form);
  editingId = '';
  mapsUrl = null;
  f.id().value = '';
  f.radius().value = String(defaultRadius());
  $('task-form-title').textContent = 'Add location';
  setFormError($('task-form-error'), '');
  setFormError($('task-link-error'), '');
  markInvalid(f.link(), false);
  if (search) search.clear();
  updatePreview();
  renderTable();
}

function editTask(t) {
  resetForm();
  editingId = t.id;
  f.id().value = t.id;
  f.title().value = t.title;
  f.type().value = t.place_type;
  f.place().value = t.place_name;
  f.link().value = t.maps_url || '';
  mapsUrl = t.maps_url || null;
  f.lat().value = String(t.lat);
  f.lng().value = String(t.lng);
  f.radius().value = String(t.radius_m);
  f.notes().value = t.notes || '';
  $('task-form-title').textContent = 'Edit location';
  updatePreview();
  renderTable();
  if (map) map.flyTo({ center: [t.lng, t.lat], zoom: Math.max(map.getZoom(), 15) });
  $('task-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  f.title().focus({ preventScroll: true });
}

function validate() {
  const form = f.form();
  clearInvalid(form);
  const problems = [];
  const title = f.title().value.trim();
  const place = f.place().value.trim();
  const p = currentPoint();
  const r = numberValue(f.radius());
  if (!title) { problems.push('a title'); markInvalid(f.title(), true); }
  if (!place) { problems.push('the place name'); markInvalid(f.place(), true); }
  if (!isLat(numberValue(f.lat()))) { problems.push('a latitude between -90 and 90'); markInvalid(f.lat(), true); }
  if (!isLng(numberValue(f.lng()))) { problems.push('a longitude between -180 and 180'); markInvalid(f.lng(), true); }
  if (!Number.isInteger(r) || r < 20 || r > 60000) { problems.push('a whole-number radius from 20 to 60000 m'); markInvalid(f.radius(), true); }
  if (problems.length) return { error: `Please enter ${problems.join(', ')}.` };
  return {
    value: {
      title,
      place_name: place,
      place_type: f.type().value,
      lat: /** @type {{lat: number}} */ (p).lat,
      lng: /** @type {{lng: number}} */ (p).lng,
      radius_m: r,
      notes: f.notes().value.trim() || null,
      maps_url: mapsUrl,
    },
  };
}

function upsertLocal(row) {
  const i = tasks.findIndex((t) => t.id === row.id);
  if (i >= 0) tasks[i] = row; else tasks.push(row);
  store.applyLocal('tasks', i >= 0 ? 'UPDATE' : 'INSERT', row);
}

async function save() {
  setFormError($('task-form-error'), '');
  if (!officerId || !isDateString(date)) {
    setFormError($('task-form-error'), 'Choose a field officer and a date first.');
    return;
  }
  const { value, error } = validate();
  if (error) {
    setFormError($('task-form-error'), error);
    return;
  }
  const officer = state.profiles.get(officerId);
  if (!officer || !officer.branch_id) {
    setFormError($('task-form-error'), 'This officer is not assigned to a branch. Set the branch in Staff & Masters first.');
    return;
  }
  if (editingId) {
    const row = await must(
      supabase.from('tasks').update(value).eq('id', editingId).select().single(),
      'Saving the location',
    );
    upsertLocal(row);
    toast({ kind: 'success', title: 'Location updated', message: row.place_name });
  } else {
    const nextSeq = tasks.reduce((m, t) => Math.max(m, t.sequence || 0), 0) + 1;
    const row = await must(
      supabase.from('tasks').insert({
        ...value, officer_id: officerId, branch_id: officer.branch_id, work_date: date, sequence: nextSeq,
      }).select().single(),
      'Adding the location',
    );
    upsertLocal(row);
    toast({ kind: 'success', title: 'Location added', message: `${row.place_name} (${row.radius_m} m geofence)` });
  }
  resetForm();
}

/** Renumbers 1..n after a delete so the sequence stays tidy. */
async function renumber() {
  sortTasks();
  const updates = [];
  tasks.forEach((t, i) => {
    if (t.sequence !== i + 1) {
      t.sequence = i + 1;
      updates.push(must(supabase.from('tasks').update({ sequence: i + 1 }).eq('id', t.id), 'Renumbering'));
    }
  });
  await Promise.all(updates);
}

async function removeTask(t) {
  const ok = await confirmDialog({
    title: 'Delete this location?',
    message: `"${t.title}" at ${t.place_name} will be removed from ${store.profileName(t.officer_id)}'s day. This cannot be undone.`,
    okLabel: 'Delete',
  });
  if (!ok) return;
  await must(supabase.from('tasks').delete().eq('id', t.id), 'Deleting the location');
  tasks = tasks.filter((x) => x.id !== t.id);
  store.applyLocal('tasks', 'DELETE', null, { id: t.id });
  if (editingId === t.id) resetForm();
  await renumber();
  renderTable();
  toast({ kind: 'success', title: 'Location deleted' });
}

async function copyYesterday() {
  if (!officerId || !isDateString(date)) return;
  const officer = state.profiles.get(officerId);
  if (!officer || !officer.branch_id) {
    toast({ kind: 'warning', title: 'This officer has no branch', message: 'Set the branch in Staff & Masters first.' });
    return;
  }
  const prev = addDays(date, -1);
  const source = await fetchAll(() => supabase.from('tasks').select('*')
    .eq('officer_id', officerId).eq('work_date', prev).order('sequence').order('id'), 'Loading yesterday\'s locations');
  if (!source.length) {
    toast({ kind: 'info', title: `No locations on ${formatShortDate(prev)} to copy` });
    return;
  }
  const fresh = source.filter((s) => !tasks.some((t) => haversine(t.lat, t.lng, s.lat, s.lng) <= 10));
  if (!fresh.length) {
    toast({ kind: 'info', title: 'Nothing to copy', message: 'All of yesterday\'s locations are already on this day.' });
    return;
  }
  let seq = tasks.reduce((m, t) => Math.max(m, t.sequence || 0), 0);
  const rows = fresh.map((s) => {
    seq += 1;
    return {
      officer_id: officerId, branch_id: officer.branch_id, work_date: date, sequence: seq,
      title: s.title, place_name: s.place_name, place_type: s.place_type, address: s.address,
      maps_url: s.maps_url, lat: s.lat, lng: s.lng, radius_m: s.radius_m, notes: s.notes,
    };
  });
  const inserted = await must(supabase.from('tasks').insert(rows).select(), 'Copying locations');
  for (const r of inserted) upsertLocal(r);
  renderTable();
  const skipped = source.length - fresh.length;
  toast({
    kind: 'success',
    title: `Copied ${inserted.length} location${inserted.length === 1 ? '' : 's'}`,
    message: skipped ? `${skipped} already present and skipped.` : undefined,
  });
}

async function useLink() {
  const input = f.link();
  const errorEl = $('task-link-error');
  setFormError(errorEl, '');
  markInvalid(input, false);
  let parsed = parseMapsInput(input.value);
  if (parsed.kind === 'short') {
    // A short link has to be followed on the server (resolve-maps-link function).
    const { data, error } = await supabase.functions.invoke('resolve-maps-link', { body: { url: parsed.url } });
    let body = data;
    if (error) {
      try {
        body = error.context && typeof error.context.json === 'function' ? await error.context.json() : null;
      } catch {
        body = null;
      }
    }
    if (error || !body || !body.url) {
      setFormError(errorEl, (body && body.error) || 'Could not open that short link. Open it in a browser and paste the full address instead.');
      markInvalid(input, true);
      return;
    }
    parsed = parseMapsInput(body.url);
    if (parsed.kind === 'coords') parsed.url = input.value.trim();
  }
  if (parsed.kind !== 'coords') {
    setFormError(errorEl, parsed.kind === 'none' ? parsed.reason : 'This link has no coordinates.');
    markInvalid(input, true);
    return;
  }
  mapsUrl = parsed.url || (looksLikeUrl(input.value) ? input.value.trim() : null);
  setPoint(parsed.lat, parsed.lng, true);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function loadTasks() {
  const my = ++loadSeq;
  if (!officerId || !isDateString(date)) {
    tasks = [];
    renderTable();
    return;
  }
  show($('tasks-loading'), true);
  try {
    const rows = await fetchAll(() => supabase.from('tasks').select('*')
      .eq('officer_id', officerId).eq('work_date', date).order('sequence').order('id'), 'Loading locations');
    if (my !== loadSeq) return;
    tasks = rows;
    if (editingId && !tasks.some((t) => t.id === editingId)) resetForm();
    renderTable();
    if (map && tasks.length && !editingId) {
      fitTo(map, tasks.map((t) => [t.lng, t.lat]), { maxZoom: 15 });
    }
  } finally {
    if (my === loadSeq) show($('tasks-loading'), false);
  }
}

function onTaskChange({ eventType, row, old }) {
  if (eventType === 'LOAD') return;
  if (eventType === 'DELETE') {
    if (tasks.some((t) => t.id === old.id)) {
      tasks = tasks.filter((t) => t.id !== old.id);
      renderTable();
    }
    return;
  }
  const mine = row.officer_id === officerId && row.work_date === date;
  const i = tasks.findIndex((t) => t.id === row.id);
  if (mine) {
    if (i >= 0) tasks[i] = row; else tasks.push(row);
    renderTable();
  } else if (i >= 0) {
    tasks.splice(i, 1);
    renderTable();
  }
}

function fillOfficers() {
  const select = /** @type {HTMLSelectElement} */ ($('tasks-officer'));
  fillSelect(select, officerOptions());
  if (select.value !== officerId) {
    officerId = select.value;
    loadTasks().catch(showError);
  }
  setControlsEnabled();
}

export default {
  init() {
    const dateInput = /** @type {HTMLInputElement} */ ($('tasks-date'));
    dateInput.value = state.today;
    date = state.today;
    const officerSelect = /** @type {HTMLSelectElement} */ ($('tasks-officer'));

    $('tasks-filter-form').addEventListener('submit', (ev) => ev.preventDefault());
    dateInput.addEventListener('change', () => {
      date = dateInput.value;
      resetForm();
      setControlsEnabled();
      loadTasks().catch(showError);
    });
    officerSelect.addEventListener('change', () => {
      officerId = officerSelect.value;
      resetForm();
      setControlsEnabled();
      loadTasks().catch(showError);
    });
    $('tasks-copy-yesterday').addEventListener('click', (ev) => {
      withBusy(/** @type {HTMLButtonElement} */ (ev.currentTarget), copyYesterday).catch(showError);
    });
    $('task-add').addEventListener('click', () => {
      resetForm();
      $('task-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
      f.title().focus({ preventScroll: true });
    });
    $('task-cancel').addEventListener('click', resetForm);

    f.form().addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('task-save')), save)
        .catch((err) => {
          setFormError($('task-form-error'), errorMessage(err));
        })
        .finally(setControlsEnabled);
    });

    const linkBtn = /** @type {HTMLButtonElement} */ ($('task-use-link'));
    const runLink = () => {
      withBusy(linkBtn, useLink).catch((err) => {
        setFormError($('task-link-error'), errorMessage(err));
        markInvalid(f.link(), true);
      });
    };
    linkBtn.addEventListener('click', runLink);
    f.link().addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        runLink();
      }
    });
    f.link().addEventListener('input', () => {
      setFormError($('task-link-error'), '');
      markInvalid(f.link(), false);
    });

    for (const input of [f.lat(), f.lng(), f.radius()]) {
      input.addEventListener('input', () => {
        markInvalid(input, false);
        updatePreview();
      });
    }
    f.place().addEventListener('input', updatePreview);

    search = createPlaceSearch({
      input: /** @type {HTMLInputElement} */ ($('place-search')),
      list: $('place-results'),
      status: $('place-search-status'),
      onPick: (place) => {
        if (!f.place().value.trim()) f.place().value = place.name;
        mapsUrl = null;
        setPoint(place.lat, place.lng, true);
      },
    });

    onAction($('tasks-body'), async (action, el) => {
      const tr = el.closest('tr');
      const t = tasks.find((x) => x.id === rowIds.get(tr));
      if (!t) return;
      if (action === 'edit') editTask(t);
      if (action === 'delete') {
        setBusy(/** @type {HTMLButtonElement} */ (el), true);
        try {
          await removeTask(t);
        } finally {
          setBusy(/** @type {HTMLButtonElement} */ (el), false);
        }
      }
    });
    $('tasks-body').addEventListener('click', (ev) => {
      if (ev.target.closest('[data-action]')) return;
      const tr = ev.target.closest('tr');
      const t = tr ? tasks.find((x) => x.id === rowIds.get(tr)) : null;
      if (t && map) map.flyTo({ center: [t.lng, t.lat], zoom: Math.max(map.getZoom(), 15) });
    });

    map = createMap($('task-map'), { zoom: 4.3 });
    whenReady(map).then(() => {
      addGeofenceLayers(map, OTHERS, { opacity: 0.1 });
      addGeofenceLayers(map, PREVIEW, { opacity: 0.22 });
      map.on('click', (e) => setPoint(e.lngLat.lat, e.lngLat.lng, false));
      updatePreview();
      updateOthers();
    });

    f.radius().value = String(defaultRadius());
    setControlsEnabled();
  },

  async show(params) {
    off = store.onMany(['profiles', 'filter'], fillOfficers);
    const offTasks = store.on('tasks', onTaskChange);
    const offResync = store.on('resync', () => loadTasks().catch(showError));
    const offSettings = store.on('settings', () => {
      if (!editingId && !f.title().value) f.radius().value = String(defaultRadius());
    });
    const prevOff = off;
    off = () => { prevOff(); offTasks(); offResync(); offSettings(); };

    requestAnimationFrame(() => map && map.resize());
    const select = /** @type {HTMLSelectElement} */ ($('tasks-officer'));
    fillSelect(select, officerOptions());
    if (params && params.date && isDateString(params.date)) {
      date = params.date;
      /** @type {HTMLInputElement} */ ($('tasks-date')).value = date;
    }
    if (params && params.officer) select.value = params.officer;
    officerId = select.value;
    setControlsEnabled();
    await loadTasks();
  },

  hide() {
    if (off) off();
    off = null;
    renderTable.cancel();
  },
};
