// Route Replay: one officer's day played back on the map with a timeline.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must, fetchAll } from '../lib/supabase.js';
import { $, clone, fill, show, fillSelect, withBusy, showError, toast } from '../lib/dom.js';
import {
  createMap, whenReady, setGeoJson, addGeofenceLayers, set3D, fitTo, makeMarker, makePopup,
  mapColors, firstSymbolLayerId, emptyCollection, tiltOf,
} from '../lib/map.js';
import { circleFeature, isLat, isLng } from '../lib/geo.js';
import {
  buildPlayback, sampleAt, virtualTimeAt, advance, toSlider, fromSlider,
} from '../lib/replay.js';
import { dayRangeUtc, formatTime, isDateString } from '../lib/tz.js';
import {
  formatDuration, formatKm, labelFor, PLACE_TYPE_LABELS, VISIT_KIND_LABELS, firstName, STATUS_LABELS,
} from '../lib/format.js';
import { officerOptions } from './shared.js';

const ROUTE_ALL = 'replay-route-all';
const ROUTE_DONE = 'replay-route-done';
const FENCES = 'replay-geofences';

let map = null;
let is3d = false;
/** @type {ReturnType<typeof buildPlayback>|null} */
let pb = null;
let vt = 0;
let playing = false;
let raf = 0;
let lastFrame = 0;
let lastRouteUpdate = 0;
let lastFollow = 0;
let dragging = false;
let officerMarker = null;
let staticMarkers = [];
/** @type {Array<{t: number, el: HTMLElement}>} */
let events = [];
let loadSeq = 0;
let offStore = null;

const el = {
  officer: () => /** @type {HTMLSelectElement} */ ($('replay-officer')),
  date: () => /** @type {HTMLInputElement} */ ($('replay-date')),
  slider: () => /** @type {HTMLInputElement} */ ($('replay-slider')),
  play: () => $('replay-play'),
};

function fillOfficers() {
  fillSelect(el.officer(), officerOptions({ includeInactive: true }));
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

function setPlaying(on) {
  playing = on && Boolean(pb && pb.points.length > 1);
  const btn = el.play();
  btn.setAttribute('aria-pressed', playing ? 'true' : 'false');
  btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  cancelAnimationFrame(raf);
  raf = 0;
  if (playing) {
    if (vt >= pb.duration) vt = 0;
    lastFrame = performance.now();
    raf = requestAnimationFrame(frame);
  }
}

function frame(now) {
  if (!playing || !pb) return;
  const speed = Number(/** @type {HTMLSelectElement} */ ($('replay-speed')).value) || 10;
  vt = advance(vt, now - lastFrame, speed, pb.duration);
  lastFrame = now;
  renderPosition(true);
  if (vt >= pb.duration) {
    setPlaying(false);
    return;
  }
  raf = requestAnimationFrame(frame);
}

function renderPosition(follow) {
  if (!pb || !pb.points.length) return;
  const s = sampleAt(pb, vt);
  if (!s) return;
  if (officerMarker) officerMarker.setLngLat([s.lng, s.lat]);
  const iso = new Date(s.time).toISOString();
  const ts = $('replay-timestamp');
  ts.textContent = formatTime(iso, store.tz(), true);
  ts.setAttribute('datetime', iso);
  $('replay-distance').textContent = formatKm(s.distance);
  if (!dragging) el.slider().value = String(toSlider(vt, pb.duration));

  const now = performance.now();
  if (now - lastRouteUpdate > 120 || !playing) {
    lastRouteUpdate = now;
    const coords = pb.points.slice(0, s.index + 1).map((p) => [p.lng, p.lat]);
    coords.push([s.lng, s.lat]);
    setGeoJson(map, ROUTE_DONE, {
      type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords.length > 1 ? coords : [coords[0], coords[0]] },
    });
    markActiveEvent(s.time);
  }
  if (follow && now - lastFollow > 300) {
    lastFollow = now;
    map.easeTo({ center: [s.lng, s.lat], ...tiltOf(map), duration: 300 });
  }
}

function markActiveEvent(time) {
  let activeEl = null;
  for (const ev of events) {
    if (ev.t <= time) activeEl = ev.el;
    ev.el.classList.remove('is-active');
  }
  if (activeEl) activeEl.classList.add('is-active');
}

function jumpTo(realMs) {
  if (!pb || !pb.points.length) return;
  vt = virtualTimeAt(pb, realMs);
  renderPosition(false);
  const s = sampleAt(pb, vt);
  if (s) map.easeTo({ center: [s.lng, s.lat], zoom: Math.max(map.getZoom(), 15), ...tiltOf(map), duration: 500 });
}

// ---------------------------------------------------------------------------
// Loading a day
// ---------------------------------------------------------------------------

function clearMap() {
  for (const m of staticMarkers) m.remove();
  staticMarkers = [];
  if (officerMarker) officerMarker.remove();
  officerMarker = null;
  if (map && map.getSource(ROUTE_ALL)) {
    setGeoJson(map, ROUTE_ALL, emptyCollection());
    setGeoJson(map, ROUTE_DONE, emptyCollection());
    setGeoJson(map, FENCES, emptyCollection());
  }
}

function addRouteLayers() {
  const c = mapColors();
  const before = firstSymbolLayerId(map);
  setGeoJson(map, ROUTE_ALL, emptyCollection());
  setGeoJson(map, ROUTE_DONE, emptyCollection());
  addGeofenceLayers(map, FENCES);
  if (!map.getLayer(ROUTE_ALL)) {
    map.addLayer({
      id: ROUTE_ALL, type: 'line', source: ROUTE_ALL,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': c.route, 'line-width': 4, 'line-opacity': 0.5 },
    }, before);
  }
  if (!map.getLayer(ROUTE_DONE)) {
    map.addLayer({
      id: ROUTE_DONE, type: 'line', source: ROUTE_DONE,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': c.routeDone, 'line-width': 5, 'line-opacity': 0.95 },
    }, before);
  }
}

async function fetchPings(officerId, range) {
  return fetchAll(() => supabase.from('location_pings')
    .select('recorded_at, lat, lng, accuracy_m, is_mock')
    .eq('officer_id', officerId)
    .gte('recorded_at', range.start)
    .lt('recorded_at', range.end)
    .order('recorded_at', { ascending: true }), 'Loading the route');
}

function timelineItem(t, kind, severity, title, text) {
  const li = clone('tpl-timeline-item');
  li.setAttribute('data-kind', kind);
  li.setAttribute('data-severity', severity);
  li.setAttribute('tabindex', '0');
  li.setAttribute('role', 'button');
  const iso = new Date(t).toISOString();
  fill(li, {
    time: { text: formatTime(iso, store.tz()), datetime: iso },
    title: { text: title },
    text: { text: text || '' },
  });
  return { t, el: li };
}

function buildEvents({ session, tasks, breaks, deviceEvents, visits }) {
  const tz = store.tz();
  const list = [];
  const ms = (v) => new Date(v).getTime();
  if (session) {
    list.push(timelineItem(ms(session.started_at), 'duty_start', 'info', 'Duty started', ''));
    if (session.ended_at) {
      list.push(timelineItem(ms(session.ended_at), 'duty_end', 'info', 'Duty ended',
        `Distance ${formatKm(session.total_distance_m)} km`));
    }
  }
  for (const t of tasks) {
    if (t.arrived_at) {
      list.push(timelineItem(ms(t.arrived_at), 'place_arrive', 'info', `Arrived at ${t.place_name}`,
        `${labelFor(PLACE_TYPE_LABELS, t.place_type)} · time spent ${formatDuration(t.dwell_seconds)}`));
    }
    if (t.left_at && t.left_at !== t.arrived_at) {
      list.push(timelineItem(ms(t.left_at), 'place_leave', 'info', `Left ${t.place_name}`,
        labelFor(STATUS_LABELS, t.status)));
    }
  }
  for (const b of breaks) {
    const end = b.ended_at ? formatTime(b.ended_at, tz) : 'still on break';
    const secs = b.ended_at ? (ms(b.ended_at) - ms(b.started_at)) / 1000 : null;
    list.push(timelineItem(ms(b.started_at), b.kind === 'declared' ? 'break' : 'idle',
      b.kind === 'declared' ? 'info' : 'warning',
      b.kind === 'declared' ? 'Break (declared)' : 'Idle stop (detected)',
      `${formatTime(b.started_at, tz)} - ${end}${secs !== null ? ` · ${formatDuration(secs)}` : ''}`));
  }
  const DEVICE = {
    location_off: ['location_off', 'critical', 'Location turned off'],
    permission_denied: ['location_off', 'critical', 'Location permission removed'],
    location_on: ['location_on', 'info', 'Location turned on'],
    permission_granted: ['location_on', 'info', 'Location permission granted'],
    mock_location: ['mock_location', 'critical', 'Fake GPS app detected'],
    app_start: ['app_start', 'info', 'App opened'],
  };
  for (const d of deviceEvents) {
    const def = DEVICE[d.type];
    if (!def) continue;
    list.push(timelineItem(ms(d.occurred_at), def[0], def[1], def[2], ''));
  }
  for (const v of visits) {
    const where = v.kind === 'task' ? 'At an assigned place' : 'Customer captured';
    list.push(timelineItem(ms(v.created_at), 'visit', v.inside_geofence === false ? 'warning' : 'info',
      `Visit: ${v.person_name}`, `${labelFor(VISIT_KIND_LABELS, v.kind)} · ${where}${v.inside_geofence === false ? ' · outside geofence' : ''}`));
  }
  list.sort((a, b) => a.t - b.t);
  return list;
}

async function load() {
  const officerId = el.officer().value;
  const date = el.date().value;
  if (!officerId || !isDateString(date)) {
    toast({ kind: 'warning', title: 'Choose an officer and a date first' });
    return;
  }
  const my = ++loadSeq;
  setPlaying(false);
  show($('replay-loading'), true);
  show($('replay-empty'), false);
  try {
    await whenReady(map);
    const range = dayRangeUtc(date, store.tz());
    const [pings, session, tasks, breaks, deviceEvents, visits] = await Promise.all([
      fetchPings(officerId, range),
      must(supabase.from('duty_sessions').select('*').eq('officer_id', officerId).eq('work_date', date).maybeSingle(), 'Loading the duty session'),
      fetchAll(() => supabase.from('tasks').select('*').eq('officer_id', officerId).eq('work_date', date).order('sequence').order('id'), 'Loading tasks'),
      fetchAll(() => supabase.from('breaks').select('*').eq('officer_id', officerId).eq('work_date', date).order('started_at').order('id'), 'Loading breaks'),
      fetchAll(() => supabase.from('device_events').select('type, occurred_at').eq('officer_id', officerId)
        .gte('occurred_at', range.start).lt('occurred_at', range.end).order('occurred_at').order('id'), 'Loading device events'),
      fetchAll(() => supabase.from('visits').select('id, kind, person_name, created_at, inside_geofence').eq('officer_id', officerId)
        .eq('work_date', date).order('created_at').order('id'), 'Loading visits'),
    ]);
    if (my !== loadSeq) return;

    clearMap();
    pb = buildPlayback(pings.map((p) => ({
      t: new Date(p.recorded_at).getTime(), lat: p.lat, lng: p.lng, acc: p.accuracy_m, mock: p.is_mock,
    })));
    vt = 0;

    const routeCoords = pb.points.map((p) => [p.lng, p.lat]);
    setGeoJson(map, ROUTE_ALL, routeCoords.length > 1
      ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: routeCoords } }
      : emptyCollection());
    setGeoJson(map, ROUTE_DONE, emptyCollection());
    setGeoJson(map, FENCES, {
      type: 'FeatureCollection',
      features: tasks.map((t) => circleFeature(t.lat, t.lng, t.radius_m, { status: t.status })),
    });

    for (const t of tasks) {
      const m = clone('tpl-marker-task');
      m.setAttribute('data-status', t.status);
      m.setAttribute('aria-label', `Assigned place ${t.place_name}`);
      fill(m, { label: { text: `${t.sequence}. ${t.place_name}` } });
      const pop = clone('tpl-popup-task');
      pop.setAttribute('data-status', t.status);
      fill(pop, {
        title: { text: t.title },
        place_name: { text: t.place_name },
        place_type: labelFor(PLACE_TYPE_LABELS, t.place_type),
        status_label: { text: labelFor(STATUS_LABELS, t.status), attrs: { 'data-status': t.status } },
        radius_m: String(t.radius_m),
        arrived_at: t.arrived_at ? formatTime(t.arrived_at, store.tz()) : null,
        left_at: t.left_at ? formatTime(t.left_at, store.tz()) : null,
      });
      staticMarkers.push(makeMarker(m, [t.lng, t.lat]).setPopup(makePopup(pop)).addTo(map));
    }

    const officer = state.profiles.get(officerId);
    const branch = officer ? state.branches.get(officer.branch_id) : null;
    if (branch && isLat(branch.lat) && isLng(branch.lng)) {
      const m = clone('tpl-marker-branch');
      fill(m, { label: { text: branch.name } });
      const pop = clone('tpl-popup-branch');
      fill(pop, {
        name: { text: branch.name },
        address: branch.address || null,
        manager_name: store.managersOf(branch.id).map((x) => x.full_name).join(', ') || null,
      });
      staticMarkers.push(makeMarker(m, [branch.lng, branch.lat]).setPopup(makePopup(pop)).addTo(map));
    }

    if (pb.points.length) {
      const m = clone('tpl-marker-officer');
      m.setAttribute('data-status', 'on_duty');
      m.setAttribute('aria-label', `Field officer ${officer ? officer.full_name : ''}`);
      fill(m, { label: { text: firstName(officer ? officer.full_name : '') } });
      officerMarker = makeMarker(m, [pb.points[0].lng, pb.points[0].lat]).addTo(map);
    }

    $('replay-distance-total').textContent = formatKm(session ? session.total_distance_m : pb.total);

    events = buildEvents({ session, tasks, breaks, deviceEvents, visits });
    $('replay-events').replaceChildren(...events.map((e) => e.el));
    show($('replay-events-empty'), events.length === 0);

    const all = [...routeCoords, ...tasks.map((t) => [t.lng, t.lat])];
    if (branch) all.push([branch.lng, branch.lat]);
    fitTo(map, all, { maxZoom: 16 });

    show($('replay-empty'), pb.points.length === 0);
    el.slider().disabled = pb.points.length < 2;
    renderPosition(false);
    if (!pb.points.length) {
      $('replay-timestamp').textContent = '--:--:--';
      $('replay-distance').textContent = '0.0';
    }
  } finally {
    if (my === loadSeq) show($('replay-loading'), false);
  }
}

export default {
  init() {
    map = createMap($('replay-map'), { scale: true });
    whenReady(map).then(addRouteLayers);
    fillOfficers();
    el.date().value = state.today;

    $('replay-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('replay-load')), load).catch(showError);
    });
    el.play().addEventListener('click', () => setPlaying(!playing));
    $('replay-restart').addEventListener('click', () => {
      vt = 0;
      renderPosition(false);
    });
    const slider = el.slider();
    slider.addEventListener('pointerdown', () => { dragging = true; });
    slider.addEventListener('pointerup', () => { dragging = false; });
    slider.addEventListener('change', () => { dragging = false; });
    slider.addEventListener('input', () => {
      if (!pb) return;
      vt = fromSlider(Number(slider.value), pb.duration);
      renderPosition(false);
    });

    const btn3d = $('replay-3d-toggle');
    btn3d.addEventListener('click', () => {
      is3d = !is3d;
      btn3d.setAttribute('aria-pressed', is3d ? 'true' : 'false');
      set3D(map, is3d);
    });

    const events$ = $('replay-events');
    const pick = (target) => {
      const li = target.closest('li');
      const ev = events.find((e) => e.el === li);
      if (ev) jumpTo(ev.t);
    };
    events$.addEventListener('click', (ev) => pick(ev.target));
    events$.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        pick(ev.target);
      }
    });
    show($('replay-events-empty'), true);
    el.slider().disabled = true;
  },

  async show(params) {
    offStore = store.onMany(['profiles', 'filter'], fillOfficers);
    requestAnimationFrame(() => map && map.resize());
    fillOfficers();
    if (params && params.officer) {
      el.officer().value = params.officer;
      if (params.date && isDateString(params.date)) el.date().value = params.date;
      if (el.officer().value === params.officer) {
        await withBusy(/** @type {HTMLButtonElement} */ ($('replay-load')), load);
      } else {
        toast({ kind: 'warning', title: 'That officer is not in the current list', message: 'Clear the branch filter and try again.' });
      }
    }
  },

  hide() {
    setPlaying(false);
    cancelAnimationFrame(raf);
    raf = 0;
    if (offStore) offStore();
    offStore = null;
  },
};
