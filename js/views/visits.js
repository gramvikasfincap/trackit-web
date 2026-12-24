// Visits: everyone met in the field, with the photo (private bucket, signed
// URLs fetched in one batch) and where it was taken.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must, fetchAll } from '../lib/supabase.js';
import { $, clone, fill, field, show, fillSelect, onAction, withBusy, showError, frameBatch, openDialog } from '../lib/dom.js';
import { formatDateTime, formatShortDate, isDateString } from '../lib/tz.js';
import { formatDistance, labelFor, VISIT_KIND_LABELS } from '../lib/format.js';
import { officerOptions } from './shared.js';

const BUCKET = 'visit-photos';
const SIGN_SECONDS = 3600;
const SELECT = '*, task:tasks(title, place_name), customer:customers(name, village)';

/** @type {any[]} */
let visits = [];
/** @type {Map<string, {url: string, at: number}>} */
const signed = new Map();
let filterDate = '';
let filterOfficer = '';
let filterKind = '';
let loadSeq = 0;
let off = null;
const rowIds = new WeakMap();
const render = frameBatch(renderRows);

async function signPaths(paths) {
  const need = [...new Set(paths.filter(Boolean))].filter((p) => {
    const s = signed.get(p);
    return !s || Date.now() - s.at > (SIGN_SECONDS - 600) * 1000;
  });
  if (!need.length) return;
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const data = await must(supabase.storage.from(BUCKET).createSignedUrls(chunk, SIGN_SECONDS), 'Loading photos');
    for (const item of data || []) {
      if (item.signedUrl && item.path) signed.set(item.path, { url: item.signedUrl, at: Date.now() });
    }
  }
}

const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });

/** "Existing · Met: Spouse · Interest: Gold loan" for a customer meeting. */
function meetingDetails(v) {
  const parts = [];
  if (v.customer_type) parts.push(`${v.customer_type} customer`);
  if (v.met_with) parts.push(`Met: ${v.met_with}`);
  if (v.product_interest) parts.push(`Interest: ${v.product_interest}`);
  if (v.address) parts.push(v.address);
  return parts.join(' · ');
}

function placeLabel(v) {
  if (v.kind === 'customer' || v.kind === 'meeting') {
    const c = v.customer;
    return c ? [c.name, c.village].filter(Boolean).join(', ') : 'Customer';
  }
  const t = v.task;
  return t ? t.place_name : '-';
}

function geofence(v) {
  if (v.inside_geofence === true) return { text: 'Inside', status: 'visited' };
  if (v.inside_geofence === false) return { text: 'Outside', status: 'missed' };
  return { text: 'Not applicable', status: 'pending' };
}

function renderRows() {
  const tz = store.tz();
  const rows = visits.filter((v) => store.inFilter(v.branch_id) && (!filterKind || v.kind === filterKind));
  $('visits-body').replaceChildren(...rows.map((v) => {
    const tr = clone('tpl-visit-row');
    const g = geofence(v);
    const photo = v.photo_path ? signed.get(v.photo_path) : null;
    fill(tr, {
      officer_name: store.profileName(v.officer_id),
      person_name: { text: v.person_name },
      person_phone: v.person_phone || null,
      kind_label: { text: labelFor(VISIT_KIND_LABELS, v.kind), attrs: { 'data-kind': v.kind } },
      place_label: placeLabel(v),
      person_email: { text: v.person_email || '' },
      purpose: v.purpose || null,
      outcome: v.outcome || null,
      meeting_details: meetingDetails(v) || null,
      next_follow_up: v.next_follow_up ? formatShortDate(v.next_follow_up) : null,
      amount: v.amount === null || v.amount === undefined ? null : rupees.format(Number(v.amount)),
      notes: v.notes || null,
      created_at: formatDateTime(v.created_at, tz),
      distance_from_branch: formatDistance(v.distance_from_branch_m),
      geofence_label: { text: g.text, attrs: { 'data-status': g.status } },
      no_photo: { hidden: Boolean(v.photo_path) },
    });
    const img = field(tr, 'photo_url');
    const btn = tr.querySelector('[data-action="view-photo"]');
    if (v.photo_path && photo) {
      img.setAttribute('src', photo.url);
      img.setAttribute('alt', `Photo of ${v.person_name}`);
    }
    if (btn) btn.hidden = !v.photo_path;
    rowIds.set(tr, v.id);
    return tr;
  }));
  show($('visits-empty'), rows.length === 0);
}

async function load() {
  const my = ++loadSeq;
  show($('visits-loading'), true);
  try {
    const rows = await fetchAll(() => {
      let q = supabase.from('visits').select(SELECT);
      if (isDateString(filterDate)) q = q.eq('work_date', filterDate);
      if (filterOfficer) q = q.eq('officer_id', filterOfficer);
      return q.order('created_at', { ascending: false }).order('id');
    }, 'Loading visits');
    if (my !== loadSeq) return;
    visits = rows;
    try {
      await signPaths(rows.map((v) => v.photo_path));
    } catch (err) {
      showError(err);
    }
    if (my !== loadSeq) return;
    render();
  } finally {
    if (my === loadSeq) show($('visits-loading'), false);
  }
}

async function onVisit({ eventType, row }) {
  if (eventType !== 'INSERT') return;
  if (filterDate && row.work_date !== filterDate) return;
  if (filterOfficer && row.officer_id !== filterOfficer) return;
  if (visits.some((v) => v.id === row.id)) return;
  const full = await must(supabase.from('visits').select(SELECT).eq('id', row.id).maybeSingle(), 'Loading the new visit');
  if (!full || visits.some((v) => v.id === full.id)) return;
  if (full.photo_path) await signPaths([full.photo_path]);
  visits.unshift(full);
  render();
}

async function openPhoto(v) {
  if (!v.photo_path) return;
  await signPaths([v.photo_path]);
  const s = signed.get(v.photo_path);
  if (!s) return;
  const img = $('photo-img');
  img.setAttribute('src', s.url);
  img.setAttribute('alt', `Photo of ${v.person_name} taken during the visit`);
  $('photo-caption').textContent = `${v.person_name} · ${store.profileName(v.officer_id)} · ${formatDateTime(v.created_at, store.tz())} · ${placeLabel(v)}`;
  openDialog($('dlg-photo'));
}

function fillOfficers() {
  fillSelect(/** @type {HTMLSelectElement} */ ($('visits-officer')), officerOptions({ includeInactive: true }));
}

export default {
  init() {
    const dateInput = /** @type {HTMLInputElement} */ ($('visits-date'));
    dateInput.value = state.today;
    filterDate = state.today;
    fillOfficers();
    $('visits-filter-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      filterDate = dateInput.value;
      filterOfficer = /** @type {HTMLSelectElement} */ ($('visits-officer')).value;
      filterKind = /** @type {HTMLSelectElement} */ ($('visits-kind')).value;
      withBusy(/** @type {HTMLButtonElement} */ ($('visits-apply')), load).catch(showError);
    });
    onAction($('visits-body'), async (action, el) => {
      if (action !== 'view-photo') return;
      const v = visits.find((x) => x.id === rowIds.get(el.closest('tr')));
      if (v) await openPhoto(v);
    });
  },

  async show(params) {
    const offA = store.on('visits', (p) => { onVisit(p).catch(showError); });
    const offB = store.onMany(['filter', 'profiles'], () => { fillOfficers(); render(); });
    const offC = store.on('resync', () => { load().catch(showError); });
    off = () => { offA(); offB(); offC(); };
    if (params && params.officer) {
      fillOfficers();
      /** @type {HTMLSelectElement} */ ($('visits-officer')).value = params.officer;
      filterOfficer = params.officer;
    }
    if (params && params.date && isDateString(params.date)) {
      filterDate = params.date;
      /** @type {HTMLInputElement} */ ($('visits-date')).value = params.date;
    }
    await load();
  },

  hide() {
    if (off) off();
    off = null;
    render.cancel();
  },
};
