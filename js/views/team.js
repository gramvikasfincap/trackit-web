// Team & Branches. Admin edits profiles directly (RLS allows it) and creates
// users through the admin-users edge function (needs the service role).
// Branch managers see their own branch and team read-only.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must } from '../lib/supabase.js';
import {
  $, clone, fill, show, fillSelect, onAction, withBusy, setFormError, markInvalid, clearInvalid,
  toast, showError, frameBatch, openDialog,
} from '../lib/dom.js';
import { createMap, whenReady, makeMarker } from '../lib/map.js';
import { isLat, isLng } from '../lib/geo.js';
import { ROLE_LABELS, labelFor, formatCoords } from '../lib/format.js';
import { errorMessage, AppError } from '../lib/errors.js';
import { branchOptions, numberValue } from './shared.js';

let off = null;
let branchMap = null;
let branchPin = null;
const userIds = new WeakMap();
const branchIds = new WeakMap();
const render = frameBatch(renderAll);

const admin = () => state.me.role === 'admin';

function renderAll() {
  const isAdmin = admin();
  const users = [...state.profiles.values()]
    .filter((p) => store.inFilter(p.branch_id) || (isAdmin && !state.branchFilter))
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
  $('users-body').replaceChildren(...users.map((p) => {
    const tr = clone('tpl-user-row');
    fill(tr, {
      full_name: { text: p.full_name },
      employee_code: p.employee_code || null,
      role_label: { text: labelFor(ROLE_LABELS, p.role), attrs: { 'data-role': p.role } },
      branch_name: store.branchName(p.branch_id),
      phone: p.phone || null,
    });
    const toggle = /** @type {HTMLInputElement} */ (tr.querySelector('[data-action="toggle-active"]'));
    if (toggle) {
      toggle.checked = Boolean(p.is_active);
      toggle.disabled = !isAdmin || p.id === state.me.id;
      toggle.setAttribute('aria-label', `${p.full_name} is active`);
    }
    const edit = tr.querySelector('[data-action="edit"]');
    if (edit) edit.hidden = !isAdmin;
    if (!p.is_active) tr.classList.add('is-stale');
    userIds.set(tr, p.id);
    return tr;
  }));
  show($('users-empty'), users.length === 0);

  const branches = [...state.branches.values()]
    .filter((b) => (isAdmin ? store.inFilter(b.id) : b.id === state.me.branch_id))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  $('branches-body').replaceChildren(...branches.map((b) => {
    const tr = clone('tpl-branch-row');
    const managers = store.managersOf(b.id).map((m) => m.full_name).join(', ');
    fill(tr, {
      name: { text: b.name },
      address: b.address || null,
      coordinates: formatCoords(b.lat, b.lng),
      manager_name: managers || null,
    });
    const edit = tr.querySelector('[data-action="edit"]');
    if (edit) edit.hidden = !isAdmin;
    branchIds.set(tr, b.id);
    return tr;
  }));
  show($('branches-empty'), branches.length === 0);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

function emailField() {
  return $('user-email').parentElement;
}

function openUser(p) {
  const form = /** @type {HTMLFormElement} */ ($('user-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('user-error'), '');
  fillSelect(/** @type {HTMLSelectElement} */ ($('user-branch')), branchOptions());
  const email = /** @type {HTMLInputElement} */ ($('user-email'));
  const password = /** @type {HTMLInputElement} */ ($('user-password'));
  $('user-dialog-title').textContent = p ? 'Edit user' : 'Add user';
  /** @type {HTMLInputElement} */ ($('user-id')).value = p ? p.id : '';
  // Email lives in auth.users, which the website cannot read; only asked on create.
  emailField().hidden = Boolean(p);
  email.required = !p;
  password.required = !p;
  password.placeholder = p ? 'Leave empty to keep the current password' : '';
  if (p) {
    /** @type {HTMLInputElement} */ ($('user-full-name')).value = p.full_name || '';
    /** @type {HTMLInputElement} */ ($('user-phone')).value = p.phone || '';
    /** @type {HTMLInputElement} */ ($('user-code')).value = p.employee_code || '';
    /** @type {HTMLSelectElement} */ ($('user-role-select')).value = p.role;
    /** @type {HTMLSelectElement} */ ($('user-branch')).value = p.branch_id || '';
  } else if (state.branchFilter) {
    /** @type {HTMLSelectElement} */ ($('user-branch')).value = state.branchFilter;
  }
  openDialog($('dlg-user'));
  $('user-full-name').focus();
}

/** Calls the admin-users edge function and returns its JSON body. */
async function invokeAdminUsers(body) {
  const { data, error } = await supabase.functions.invoke('admin-users', { body });
  if (error) {
    let message = error.message || 'The user service failed.';
    try {
      const ctx = error.context;
      if (ctx && typeof ctx.json === 'function') {
        const j = await ctx.json();
        if (j && j.error) message = j.error;
      }
    } catch {
      // keep the generic message
    }
    throw new AppError(message, error);
  }
  if (data && data.error) throw new AppError(String(data.error));
  return data || {};
}

async function saveUser() {
  const err = $('user-error');
  setFormError(err, '');
  const form = /** @type {HTMLFormElement} */ ($('user-form'));
  clearInvalid(form);
  const id = /** @type {HTMLInputElement} */ ($('user-id')).value;
  const nameEl = /** @type {HTMLInputElement} */ ($('user-full-name'));
  const emailEl = /** @type {HTMLInputElement} */ ($('user-email'));
  const passEl = /** @type {HTMLInputElement} */ ($('user-password'));
  const branchEl = /** @type {HTMLSelectElement} */ ($('user-branch'));
  const full_name = nameEl.value.trim();
  const email = emailEl.value.trim();
  const password = passEl.value;
  const phone = /** @type {HTMLInputElement} */ ($('user-phone')).value.trim() || null;
  const employee_code = /** @type {HTMLInputElement} */ ($('user-code')).value.trim() || null;
  const role = /** @type {HTMLSelectElement} */ ($('user-role-select')).value;
  const branch_id = branchEl.value || null;

  const problems = [];
  if (!full_name) { problems.push('the full name'); markInvalid(nameEl, true); }
  if (!id && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { problems.push('a valid email address'); markInvalid(emailEl, true); }
  if ((!id || password) && password.length < 8) { problems.push('a password of at least 8 characters'); markInvalid(passEl, true); }
  if (role !== 'admin' && !branch_id) { problems.push('a branch (needed for branch managers and field officers)'); markInvalid(branchEl, true); }
  if (problems.length) {
    setFormError(err, `Please enter ${problems.join(', ')}.`);
    return;
  }
  if (id === state.me.id && role !== 'admin') {
    setFormError(err, 'You cannot remove your own admin role.');
    return;
  }

  if (id) {
    const row = await must(
      supabase.from('profiles').update({ full_name, phone, employee_code, role, branch_id }).eq('id', id).select().single(),
      'Saving the user',
    );
    store.upsertProfile(row);
    if (password) await invokeAdminUsers({ action: 'set_password', user_id: id, password });
    toast({ kind: 'success', title: 'User saved', message: password ? 'Profile and password updated.' : row.full_name });
  } else {
    await invokeAdminUsers({ action: 'create', email, password, full_name, phone, employee_code, role, branch_id });
    await store.loadProfiles();
    toast({ kind: 'success', title: 'User created', message: `${full_name} can now sign in with ${email}.` });
  }
  /** @type {HTMLDialogElement} */ ($('dlg-user')).close();
}

async function toggleActive(p, input) {
  const next = input.checked;
  input.disabled = true;
  try {
    const row = await must(supabase.from('profiles').update({ is_active: next }).eq('id', p.id).select().single(), 'Updating the user');
    store.upsertProfile(row);
    toast({ kind: 'success', title: next ? 'User activated' : 'User deactivated', message: row.full_name });
  } catch (err) {
    input.checked = !next;
    throw err;
  } finally {
    input.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

function branchPoint() {
  const lat = numberValue(/** @type {HTMLInputElement} */ ($('branch-lat')));
  const lng = numberValue(/** @type {HTMLInputElement} */ ($('branch-lng')));
  return isLat(lat) && isLng(lng) ? { lat, lng } : null;
}

function placeBranchPin(fly) {
  if (!branchMap) return;
  const p = branchPoint();
  if (!p) {
    if (branchPin) branchPin.remove();
    branchPin = null;
    return;
  }
  if (!branchPin) {
    const el = clone('tpl-marker-branch');
    el.setAttribute('aria-label', 'Branch office. Drag to move.');
    branchPin = makeMarker(el, [p.lng, p.lat], { draggable: true }).addTo(branchMap);
    branchPin.on('dragend', () => {
      const ll = branchPin.getLngLat();
      setBranchPoint(ll.lat, ll.lng, false);
    });
  }
  const lbl = branchPin.getElement().querySelector('[data-field="label"]');
  if (lbl) lbl.textContent = /** @type {HTMLInputElement} */ ($('branch-name')).value.trim();
  branchPin.setLngLat([p.lng, p.lat]);
  if (fly) branchMap.jumpTo({ center: [p.lng, p.lat], zoom: 15 });
}

function setBranchPoint(lat, lng, fly) {
  /** @type {HTMLInputElement} */ ($('branch-lat')).value = lat.toFixed(6);
  /** @type {HTMLInputElement} */ ($('branch-lng')).value = lng.toFixed(6);
  markInvalid($('branch-lat'), false);
  markInvalid($('branch-lng'), false);
  placeBranchPin(fly);
}

function openBranch(b) {
  const form = /** @type {HTMLFormElement} */ ($('branch-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('branch-error'), '');
  $('branch-dialog-title').textContent = b ? 'Edit branch' : 'Add branch';
  /** @type {HTMLInputElement} */ ($('branch-id')).value = b ? b.id : '';
  /** @type {HTMLInputElement} */ ($('branch-name')).value = b ? b.name : '';
  /** @type {HTMLInputElement} */ ($('branch-address')).value = b ? b.address || '' : '';
  /** @type {HTMLInputElement} */ ($('branch-lat')).value = b ? String(b.lat) : '';
  /** @type {HTMLInputElement} */ ($('branch-lng')).value = b ? String(b.lng) : '';
  openDialog($('dlg-branch'));
  if (!branchMap) {
    branchMap = createMap($('branch-map'));
    whenReady(branchMap).then(() => {
      branchMap.on('click', (e) => setBranchPoint(e.lngLat.lat, e.lngLat.lng, false));
    });
  }
  requestAnimationFrame(() => {
    branchMap.resize();
    placeBranchPin(true);
  });
  $('branch-name').focus();
}

async function saveBranch() {
  const err = $('branch-error');
  setFormError(err, '');
  const form = /** @type {HTMLFormElement} */ ($('branch-form'));
  clearInvalid(form);
  const id = /** @type {HTMLInputElement} */ ($('branch-id')).value;
  const nameEl = /** @type {HTMLInputElement} */ ($('branch-name'));
  const name = nameEl.value.trim();
  const address = /** @type {HTMLInputElement} */ ($('branch-address')).value.trim() || null;
  const p = branchPoint();
  const problems = [];
  if (!name) { problems.push('the branch name'); markInvalid(nameEl, true); }
  if (!p) {
    problems.push('the office location (click the map or enter latitude and longitude)');
    markInvalid($('branch-lat'), !isLat(numberValue(/** @type {HTMLInputElement} */ ($('branch-lat')))));
    markInvalid($('branch-lng'), !isLng(numberValue(/** @type {HTMLInputElement} */ ($('branch-lng')))));
  }
  if (problems.length) {
    setFormError(err, `Please enter ${problems.join(', ')}.`);
    return;
  }
  const value = { name, address, lat: p.lat, lng: p.lng };
  const row = id
    ? await must(supabase.from('branches').update(value).eq('id', id).select().single(), 'Saving the branch')
    : await must(supabase.from('branches').insert(value).select().single(), 'Adding the branch');
  store.upsertBranch(row);
  toast({ kind: 'success', title: id ? 'Branch saved' : 'Branch added', message: row.name });
  /** @type {HTMLDialogElement} */ ($('dlg-branch')).close();
}

export default {
  init() {
    $('user-add').addEventListener('click', () => openUser(null));
    $('branch-add').addEventListener('click', () => openBranch(null));

    $('user-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('user-save')), saveUser)
        .catch((e) => setFormError($('user-error'), errorMessage(e)));
    });
    $('branch-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('branch-save')), saveBranch)
        .catch((e) => setFormError($('branch-error'), errorMessage(e)));
    });
    for (const id of ['branch-lat', 'branch-lng']) {
      $(id).addEventListener('input', () => placeBranchPin(false));
    }

    onAction($('users-body'), (action, el) => {
      if (action !== 'edit' || !admin()) return;
      const p = state.profiles.get(userIds.get(el.closest('tr')));
      if (p) openUser(p);
    });
    $('users-body').addEventListener('change', (ev) => {
      const input = ev.target.closest('[data-action="toggle-active"]');
      if (!input || !admin()) return;
      const p = state.profiles.get(userIds.get(input.closest('tr')));
      if (p) toggleActive(p, input).catch(showError);
    });
    onAction($('branches-body'), (action, el) => {
      if (action !== 'edit' || !admin()) return;
      const b = state.branches.get(branchIds.get(el.closest('tr')));
      if (b) openBranch(b);
    });
  },

  show() {
    off = store.onMany(['profiles', 'branches', 'filter'], render);
    show($('team-loading'), false);
    render();
  },

  hide() {
    if (off) off();
    off = null;
    render.cancel();
  },
};
