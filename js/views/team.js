// Staff & Masters: staff (employee) master, branch master, region master, role
// master and fencing master. An admin edits the masters directly (RLS allows it) and creates
// staff logins through the admin-users edge function (needs the service role).
// Branch managers see their own branch and team read-only.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must } from '../lib/supabase.js';
import {
  $, clone, fill, show, fillSelect, onAction, withBusy, setFormError, markInvalid, clearInvalid,
  toast, showError, frameBatch, openDialog, confirmDialog, debounce,
} from '../lib/dom.js';
import { createMap, whenReady, makeMarker, setGeoJson, addGeofenceLayers, fitTo } from '../lib/map.js';
import { isLat, isLng, circleFeature } from '../lib/geo.js';
import { ROLE_LABELS, FENCE_SCOPE_LABELS, labelFor, formatCoords } from '../lib/format.js';
import { errorMessage, AppError } from '../lib/errors.js';
import { toCsv } from '../lib/csv.js';
import { stateOptions } from '../lib/india.js';
import { branchOptions, numberValue } from './shared.js';

const TABS = ['staff', 'branches', 'regions', 'roles', 'fences'];
const FENCE_PREVIEW = 'fence-preview';
const FENCE_DEFAULT_RADIUS = { branch: 10000, staff: 5000, customer: 100 };
const FENCE_TARGET_LABEL = { branch: 'Branch', staff: 'Staff member', customer: 'Customer' };
const FENCE_RADIUS_HINT = {
  branch: 'How far from the centre staff of this branch may go, for example 10000 for 10 km.',
  staff: 'How far from the centre this person may go, for example 5000 for 5 km.',
  customer: 'How close a visit must be recorded, for example 100.',
};

let off = null;
let branchMap = null;
let branchPin = null;
let fenceMap = null;
let fenceMapReady = false;
let activeTab = 'staff';
let staffQuery = '';
let staffRole = '';
const userIds = new WeakMap();
const branchIds = new WeakMap();
const regionIds = new WeakMap();
const roleIds = new WeakMap();
const fenceIds = new WeakMap();
const render = frameBatch(renderAll);

const admin = () => state.me.role === 'admin';
const input = (id) => /** @type {HTMLInputElement} */ ($(id));
const select = (id) => /** @type {HTMLSelectElement} */ ($(id));
const byName = (a, b) => String(a.name).localeCompare(String(b.name));

function setStatus(tr, active) {
  fill(tr, { status_label: { text: active ? 'Active' : 'Inactive', attrs: { 'data-status': active ? 'on_duty' : 'off_duty' } } });
  tr.classList.toggle('is-stale', !active);
}

/** Staff the signed-in person may see, before search and role filter. */
function visibleStaff() {
  const isAdmin = admin();
  return [...state.profiles.values()]
    .filter((p) => store.inFilter(p.branch_id) || (isAdmin && !state.branchFilter));
}

function filteredStaff() {
  const q = staffQuery;
  return visibleStaff()
    .filter((p) => !staffRole || p.role_id === staffRole)
    .filter((p) => !q || [p.employee_code, p.full_name, p.phone, p.email, p.designation]
      .some((v) => v && String(v).toLowerCase().includes(q)))
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
}

function staffState(p) {
  return p.state || state.branches.get(p.branch_id)?.state || null;
}

function renderAll() {
  const isAdmin = admin();

  // ---- Staff master ----
  const roleFilter = select('staff-role-filter');
  fillSelect(roleFilter, [...state.roles.values()].sort(byName).map((r) => ({ value: r.id, label: r.name })));
  staffRole = roleFilter.value;
  const users = filteredStaff();
  $('users-body').replaceChildren(...users.map((p) => {
    const tr = clone('tpl-user-row');
    fill(tr, {
      employee_code: p.employee_code || null,
      full_name: { text: p.full_name },
      designation: p.designation || null,
      role_label: { text: store.roleName(p), attrs: { 'data-role': p.role } },
      state: staffState(p),
      branch_name: store.branchName(p.branch_id),
      phone: p.phone || null,
      email: p.email || null,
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

  // ---- Branch master ----
  const branches = [...state.branches.values()]
    .filter((b) => (isAdmin ? store.inFilter(b.id) : b.id === state.me.branch_id))
    .sort(byName);
  const staffPerBranch = new Map();
  const staffPerRole = new Map();
  for (const p of state.profiles.values()) {
    if (p.branch_id) staffPerBranch.set(p.branch_id, (staffPerBranch.get(p.branch_id) || 0) + 1);
    if (p.role_id) staffPerRole.set(p.role_id, (staffPerRole.get(p.role_id) || 0) + 1);
  }
  $('branches-body').replaceChildren(...branches.map((b) => {
    const tr = clone('tpl-branch-row');
    const managers = store.managersOf(b.id).map((m) => m.full_name).join(', ');
    fill(tr, {
      code: b.code || null,
      name: { text: b.name },
      region_name: b.region_id ? store.regionName(b.region_id) : null,
      state: b.state || null,
      address: b.address || null,
      manager_name: managers || null,
      staff_count: String(staffPerBranch.get(b.id) || 0),
    });
    setStatus(tr, b.is_active !== false);
    const edit = tr.querySelector('[data-action="edit"]');
    if (edit) edit.hidden = !isAdmin;
    branchIds.set(tr, b.id);
    return tr;
  }));
  show($('branches-empty'), branches.length === 0);

  // ---- Region master ----
  const regions = [...state.regions.values()].sort(byName);
  const branchesPerRegion = new Map();
  for (const b of state.branches.values()) {
    if (b.region_id) branchesPerRegion.set(b.region_id, (branchesPerRegion.get(b.region_id) || 0) + 1);
  }
  $('regions-body').replaceChildren(...regions.map((r) => {
    const tr = clone('tpl-region-row');
    fill(tr, {
      code: r.code || null,
      name: { text: r.name },
      state: r.state || null,
      branch_count: String(branchesPerRegion.get(r.id) || 0),
    });
    setStatus(tr, r.is_active !== false);
    for (const btn of tr.querySelectorAll('[data-action]')) btn.hidden = !isAdmin;
    regionIds.set(tr, r.id);
    return tr;
  }));
  show($('regions-empty'), regions.length === 0);

  // ---- Role master ----
  const roles = [...state.roles.values()]
    .sort((a, b) => Number(b.is_system) - Number(a.is_system) || byName(a, b));
  $('roles-body').replaceChildren(...roles.map((r) => {
    const tr = clone('tpl-role-row');
    fill(tr, {
      name: { text: r.name },
      access_label: { text: labelFor(ROLE_LABELS, r.access), attrs: { 'data-role': r.access } },
      description: r.description || null,
      staff_count: String(staffPerRole.get(r.id) || 0),
      type_label: r.is_system ? 'Built-in' : 'Custom',
    });
    setStatus(tr, r.is_active !== false);
    const edit = tr.querySelector('[data-action="edit"]');
    if (edit) edit.hidden = !isAdmin;
    const del = tr.querySelector('[data-action="delete"]');
    if (del) del.hidden = !isAdmin || r.is_system;
    roleIds.set(tr, r.id);
    return tr;
  }));

  // ---- Fencing master ----
  const scopeFilter = select('fence-scope-filter').value;
  const allFences = [...state.fences.values()].filter((f) => (isAdmin ? store.inFilter(f.branch_id) : true));
  const fences = allFences
    .filter((f) => !scopeFilter || f.scope === scopeFilter)
    .map((f) => ({ f, target: fenceTarget(f) }))
    .sort((a, b) => a.f.scope.localeCompare(b.f.scope) || a.target.name.localeCompare(b.target.name));
  $('fences-body').replaceChildren(...fences.map(({ f, target }) => {
    const tr = clone('tpl-fence-row');
    fill(tr, {
      scope_label: { text: labelFor(FENCE_SCOPE_LABELS, f.scope), attrs: { 'data-scope': f.scope } },
      target_name: { text: target.name },
      target_sub: { text: target.sub },
      name: f.name || null,
      radius: formatRadius(f.radius_m),
      centre: formatCoords(f.lat, f.lng),
    });
    setStatus(tr, f.is_active !== false);
    for (const btn of tr.querySelectorAll('[data-action]')) btn.hidden = !isAdmin;
    fenceIds.set(tr, f.id);
    return tr;
  }));
  show($('fences-empty'), fences.length === 0);

  fill($('masters-tabs'), {
    count_fences: String(allFences.length),
    count_staff: String(visibleStaff().length),
    count_branches: String(branches.length),
    count_regions: String(regions.length),
    count_roles: String(roles.length),
  });
}

function showTab(name) {
  activeTab = TABS.includes(name) ? name : 'staff';
  for (const tab of TABS) {
    const btn = $(`tab-${tab}`);
    const on = tab === activeTab;
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    btn.tabIndex = on ? 0 : -1;
    show($(`panel-${tab}`), on);
  }
}

// ---------------------------------------------------------------------------
// Staff master
// ---------------------------------------------------------------------------

function activeRoleOptions(currentId) {
  return [...state.roles.values()]
    .filter((r) => r.is_active || r.id === currentId)
    .sort(byName)
    .map((r) => ({ value: r.id, label: r.is_active ? r.name : `${r.name} (inactive)` }));
}

function updateRoleHint() {
  const role = state.roles.get(select('user-role-select').value);
  $('user-role-hint').textContent = role ? `Access level: ${labelFor(ROLE_LABELS, role.access)}` : '';
}

function fillDesignations() {
  const seen = new Set();
  for (const p of state.profiles.values()) if (p.designation) seen.add(p.designation);
  $('designation-list').replaceChildren(...[...seen].sort().map((d) => {
    const opt = clone('tpl-option');
    opt.value = d;
    opt.textContent = d;
    return opt;
  }));
}

function openUser(p) {
  const form = /** @type {HTMLFormElement} */ ($('user-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('user-error'), '');
  fillSelect(select('user-branch'), branchOptions());
  fillSelect(select('user-role-select'), activeRoleOptions(p ? p.role_id : null));
  fillSelect(select('user-state'), stateOptions(p ? p.state : null));
  fillDesignations();
  const email = input('user-email');
  const password = input('user-password');
  $('user-dialog-title').textContent = p ? 'Edit staff' : 'Add staff';
  input('user-id').value = p ? p.id : '';
  // The sign-in email is fixed once the login exists.
  email.readOnly = Boolean(p);
  email.required = !p;
  $('user-email-hint').textContent = p
    ? 'The sign-in email cannot be changed here.'
    : 'The person signs in with this email.';
  password.required = !p;
  password.placeholder = p ? 'Leave empty to keep the current password' : '';
  if (p) {
    input('user-code').value = p.employee_code || '';
    input('user-full-name').value = p.full_name || '';
    input('user-designation').value = p.designation || '';
    select('user-role-select').value = p.role_id || '';
    select('user-state').value = staffState(p) || '';
    select('user-branch').value = p.branch_id || '';
    input('user-phone').value = p.phone || '';
    email.value = p.email || '';
  } else {
    const fieldOfficer = [...state.roles.values()].find((r) => r.is_system && r.access === 'field_officer');
    if (fieldOfficer) select('user-role-select').value = fieldOfficer.id;
    if (state.branchFilter) {
      select('user-branch').value = state.branchFilter;
      select('user-state').value = state.branches.get(state.branchFilter)?.state || '';
    }
  }
  updateRoleHint();
  openDialog($('dlg-user'));
  $('user-code').focus();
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
  const id = input('user-id').value;
  const codeEl = input('user-code');
  const nameEl = input('user-full-name');
  const roleEl = select('user-role-select');
  const emailEl = input('user-email');
  const passEl = input('user-password');
  const phoneEl = input('user-phone');
  const branchEl = select('user-branch');
  const employee_code = codeEl.value.trim() || null;
  const full_name = nameEl.value.trim();
  const designation = input('user-designation').value.trim() || null;
  const role_id = roleEl.value || null;
  const role = state.roles.get(role_id);
  const staff_state = select('user-state').value || null;
  const branch_id = branchEl.value || null;
  const phone = phoneEl.value.trim() || null;
  const email = emailEl.value.trim();
  const password = passEl.value;

  const problems = [];
  if (!employee_code) { problems.push('the employee ID'); markInvalid(codeEl, true); }
  if (!full_name) { problems.push('the employee name'); markInvalid(nameEl, true); }
  if (!role) { problems.push('a role'); markInvalid(roleEl, true); }
  if (role && role.access !== 'admin' && !branch_id) {
    problems.push('a branch (needed for every role except Admin)');
    markInvalid(branchEl, true);
  }
  if (phone && !/^[0-9+\-\s()]{7,20}$/.test(phone)) { problems.push('a valid mobile number'); markInvalid(phoneEl, true); }
  if (!id && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { problems.push('a valid email ID'); markInvalid(emailEl, true); }
  if ((!id || password) && password.length < 8) { problems.push('a password of at least 8 characters'); markInvalid(passEl, true); }
  if (problems.length) {
    setFormError(err, `Please enter ${problems.join(', ')}.`);
    return;
  }
  if (id === state.me.id && role.access !== 'admin') {
    setFormError(err, 'You cannot remove your own admin access.');
    return;
  }
  const duplicate = [...state.profiles.values()].find((p) => p.id !== id
    && p.employee_code && p.employee_code.toLowerCase() === employee_code.toLowerCase());
  if (duplicate) {
    markInvalid(codeEl, true);
    setFormError(err, `Employee ID ${employee_code} already belongs to ${duplicate.full_name}.`);
    return;
  }

  if (id) {
    const row = await must(
      supabase.from('profiles')
        .update({ full_name, phone, employee_code, role_id, branch_id, designation, state: staff_state })
        .eq('id', id).select().single(),
      'Saving the staff details',
    );
    store.upsertProfile(row);
    if (password) await invokeAdminUsers({ action: 'set_password', user_id: id, password });
    toast({ kind: 'success', title: 'Staff saved', message: password ? 'Details and password updated.' : row.full_name });
  } else {
    await invokeAdminUsers({
      action: 'create', email, password, full_name, phone, employee_code, role_id, branch_id, designation, state: staff_state,
    });
    await store.loadProfiles();
    toast({ kind: 'success', title: 'Staff ID created', message: `${full_name} can now sign in with ${email}.` });
  }
  /** @type {HTMLDialogElement} */ ($('dlg-user')).close();
}

async function toggleActive(p, toggle) {
  const next = toggle.checked;
  toggle.disabled = true;
  try {
    const row = await must(supabase.from('profiles').update({ is_active: next }).eq('id', p.id).select().single(), 'Updating the staff member');
    store.upsertProfile(row);
    toast({ kind: 'success', title: next ? 'Staff activated' : 'Staff deactivated', message: row.full_name });
  } catch (err) {
    toggle.checked = !next;
    throw err;
  } finally {
    toggle.disabled = false;
  }
}

function exportStaff() {
  const rows = filteredStaff();
  if (!rows.length) {
    toast({ kind: 'info', title: 'Nothing to export' });
    return;
  }
  const headers = ['Employee ID', 'Employee name', 'Designation', 'Role', 'Access level', 'State', 'Region', 'Branch',
    'Mobile no.', 'Email ID', 'Active'];
  const data = rows.map((p) => {
    const branch = state.branches.get(p.branch_id);
    return [
      p.employee_code || '', p.full_name, p.designation || '', store.roleName(p), labelFor(ROLE_LABELS, p.role),
      staffState(p) || '', branch && branch.region_id ? store.regionName(branch.region_id) : '',
      branch ? branch.name : '', p.phone || '', p.email || '', p.is_active ? 'Yes' : 'No',
    ];
  });
  const blob = new Blob([toCsv(headers, data, { bom: true })], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `trackit-staff-${state.today}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------------------------------------------------------------------------
// Branch master
// ---------------------------------------------------------------------------

function branchPoint() {
  const lat = numberValue(input('branch-lat'));
  const lng = numberValue(input('branch-lng'));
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
  if (lbl) lbl.textContent = input('branch-name').value.trim();
  branchPin.setLngLat([p.lng, p.lat]);
  if (fly) branchMap.jumpTo({ center: [p.lng, p.lat], zoom: 15 });
}

function setBranchPoint(lat, lng, fly) {
  input('branch-lat').value = lat.toFixed(6);
  input('branch-lng').value = lng.toFixed(6);
  markInvalid($('branch-lat'), false);
  markInvalid($('branch-lng'), false);
  placeBranchPin(fly);
}

function regionOptions(currentId) {
  return [...state.regions.values()]
    .filter((r) => r.is_active || r.id === currentId)
    .sort(byName)
    .map((r) => ({ value: r.id, label: r.code ? `${r.name} (${r.code})` : r.name }));
}

function openBranch(b) {
  const form = /** @type {HTMLFormElement} */ ($('branch-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('branch-error'), '');
  fillSelect(select('branch-region'), regionOptions(b ? b.region_id : null));
  fillSelect(select('branch-state'), stateOptions(b ? b.state : null));
  $('branch-dialog-title').textContent = b ? 'Edit branch' : 'Add branch';
  input('branch-id').value = b ? b.id : '';
  input('branch-code').value = b ? b.code || '' : '';
  input('branch-name').value = b ? b.name : '';
  select('branch-region').value = b ? b.region_id || '' : '';
  select('branch-state').value = b ? b.state || '' : '';
  input('branch-active').checked = b ? b.is_active !== false : true;
  input('branch-address').value = b ? b.address || '' : '';
  input('branch-lat').value = b ? String(b.lat) : '';
  input('branch-lng').value = b ? String(b.lng) : '';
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
  $('branch-code').focus();
}

async function saveBranch() {
  const err = $('branch-error');
  setFormError(err, '');
  const form = /** @type {HTMLFormElement} */ ($('branch-form'));
  clearInvalid(form);
  const id = input('branch-id').value;
  const nameEl = input('branch-name');
  const codeEl = input('branch-code');
  const name = nameEl.value.trim();
  const code = codeEl.value.trim() || null;
  const address = input('branch-address').value.trim() || null;
  const region_id = select('branch-region').value || null;
  const branch_state = select('branch-state').value || null;
  const is_active = input('branch-active').checked;
  const p = branchPoint();
  const problems = [];
  if (!name) { problems.push('the branch name'); markInvalid(nameEl, true); }
  if (!p) {
    problems.push('the office location (click the map or enter latitude and longitude)');
    markInvalid($('branch-lat'), !isLat(numberValue(input('branch-lat'))));
    markInvalid($('branch-lng'), !isLng(numberValue(input('branch-lng'))));
  }
  if (problems.length) {
    setFormError(err, `Please enter ${problems.join(', ')}.`);
    return;
  }
  if (code && [...state.branches.values()].some((b) => b.id !== id && b.code && b.code.toLowerCase() === code.toLowerCase())) {
    markInvalid(codeEl, true);
    setFormError(err, `Branch code ${code} is already used by another branch.`);
    return;
  }
  const value = { name, code, address, region_id, state: branch_state, is_active, lat: p.lat, lng: p.lng };
  const row = id
    ? await must(supabase.from('branches').update(value).eq('id', id).select().single(), 'Saving the branch')
    : await must(supabase.from('branches').insert(value).select().single(), 'Adding the branch');
  store.upsertBranch(row);
  toast({ kind: 'success', title: id ? 'Branch saved' : 'Branch added', message: row.name });
  /** @type {HTMLDialogElement} */ ($('dlg-branch')).close();
}

// ---------------------------------------------------------------------------
// Region master
// ---------------------------------------------------------------------------

function openRegion(r) {
  const form = /** @type {HTMLFormElement} */ ($('region-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('region-error'), '');
  fillSelect(select('region-state'), stateOptions(r ? r.state : null));
  $('region-dialog-title').textContent = r ? 'Edit region' : 'Add region';
  input('region-id').value = r ? r.id : '';
  input('region-name').value = r ? r.name : '';
  input('region-code').value = r ? r.code || '' : '';
  select('region-state').value = r ? r.state || '' : '';
  input('region-active').checked = r ? r.is_active !== false : true;
  openDialog($('dlg-region'));
  $('region-name').focus();
}

async function saveRegion() {
  const err = $('region-error');
  setFormError(err, '');
  clearInvalid(/** @type {HTMLFormElement} */ ($('region-form')));
  const id = input('region-id').value;
  const nameEl = input('region-name');
  const codeEl = input('region-code');
  const name = nameEl.value.trim();
  const code = codeEl.value.trim() || null;
  if (!name) {
    markInvalid(nameEl, true);
    setFormError(err, 'Please enter the region name.');
    return;
  }
  const others = [...state.regions.values()].filter((r) => r.id !== id);
  if (others.some((r) => r.name.trim().toLowerCase() === name.toLowerCase())) {
    markInvalid(nameEl, true);
    setFormError(err, `A region called ${name} already exists.`);
    return;
  }
  if (code && others.some((r) => r.code && r.code.trim().toLowerCase() === code.toLowerCase())) {
    markInvalid(codeEl, true);
    setFormError(err, `Region code ${code} is already used.`);
    return;
  }
  const value = { name, code, state: select('region-state').value || null, is_active: input('region-active').checked };
  const row = id
    ? await must(supabase.from('regions').update(value).eq('id', id).select().single(), 'Saving the region')
    : await must(supabase.from('regions').insert(value).select().single(), 'Adding the region');
  store.upsertRegion(row);
  toast({ kind: 'success', title: id ? 'Region saved' : 'Region added', message: row.name });
  /** @type {HTMLDialogElement} */ ($('dlg-region')).close();
}

async function deleteRegion(r) {
  const used = [...state.branches.values()].filter((b) => b.region_id === r.id).length;
  const ok = await confirmDialog({
    title: 'Delete this region?',
    message: used
      ? `${r.name} will be deleted. ${used} branch${used === 1 ? '' : 'es'} in it will be left without a region. This cannot be undone.`
      : `${r.name} will be deleted. This cannot be undone.`,
    okLabel: 'Delete',
  });
  if (!ok) return;
  await must(supabase.from('regions').delete().eq('id', r.id), 'Deleting the region');
  store.removeRegion(r.id);
  toast({ kind: 'success', title: 'Region deleted', message: r.name });
}

// ---------------------------------------------------------------------------
// Role master
// ---------------------------------------------------------------------------

function openRole(r) {
  const form = /** @type {HTMLFormElement} */ ($('role-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('role-error'), '');
  $('role-dialog-title').textContent = r ? 'Edit role' : 'Add role';
  input('role-id').value = r ? r.id : '';
  input('role-name').value = r ? r.name : '';
  select('role-access').value = r ? r.access : 'field_officer';
  input('role-description').value = r ? r.description || '' : '';
  input('role-active').checked = r ? r.is_active !== false : true;
  const builtIn = Boolean(r && r.is_system);
  select('role-access').disabled = builtIn;
  input('role-active').disabled = builtIn;
  $('role-access-hint').textContent = builtIn
    ? 'This is a built-in role: its access level cannot be changed.'
    : 'Changing this changes what every staff member in the role can do.';
  openDialog($('dlg-role'));
  $('role-name').focus();
}

async function saveRole() {
  const err = $('role-error');
  setFormError(err, '');
  clearInvalid(/** @type {HTMLFormElement} */ ($('role-form')));
  const id = input('role-id').value;
  const current = id ? state.roles.get(id) : null;
  const nameEl = input('role-name');
  const name = nameEl.value.trim();
  const access = select('role-access').value;
  if (!name) {
    markInvalid(nameEl, true);
    setFormError(err, 'Please enter the role name.');
    return;
  }
  if ([...state.roles.values()].some((r) => r.id !== id && r.name.trim().toLowerCase() === name.toLowerCase())) {
    markInvalid(nameEl, true);
    setFormError(err, `A role called ${name} already exists.`);
    return;
  }
  const accessChanged = Boolean(current && !current.is_system && current.access !== access);
  if (accessChanged) {
    const staff = [...state.profiles.values()].filter((p) => p.role_id === id).length;
    if (staff) {
      const ok = await confirmDialog({
        title: 'Change the access level?',
        message: `${staff} staff member${staff === 1 ? ' has' : 's have'} this role. They will get ${labelFor(ROLE_LABELS, access)} access as soon as you save.`,
        okLabel: 'Change access',
      });
      if (!ok) return;
    }
  }
  const value = { name, description: input('role-description').value.trim() || null };
  if (!current || !current.is_system) {
    value.access = access;
    value.is_active = input('role-active').checked;
  }
  const row = id
    ? await must(supabase.from('roles').update(value).eq('id', id).select().single(), 'Saving the role')
    : await must(supabase.from('roles').insert(value).select().single(), 'Adding the role');
  store.upsertRole(row);
  // Staff in the role follow its access level in the database; refresh them.
  if (accessChanged) await store.loadProfiles();
  toast({ kind: 'success', title: id ? 'Role saved' : 'Role added', message: row.name });
  /** @type {HTMLDialogElement} */ ($('dlg-role')).close();
}

async function deleteRole(r) {
  const staff = [...state.profiles.values()].filter((p) => p.role_id === r.id).length;
  if (staff) {
    toast({
      kind: 'warning',
      title: 'This role is in use',
      message: `${staff} staff member${staff === 1 ? ' has' : 's have'} it. Give them another role first, or mark the role inactive.`,
    });
    return;
  }
  const ok = await confirmDialog({
    title: 'Delete this role?',
    message: `${r.name} will be deleted. This cannot be undone.`,
    okLabel: 'Delete',
  });
  if (!ok) return;
  await must(supabase.from('roles').delete().eq('id', r.id), 'Deleting the role');
  store.removeRole(r.id);
  toast({ kind: 'success', title: 'Role deleted', message: r.name });
}

// ---------------------------------------------------------------------------
// Fencing master
// ---------------------------------------------------------------------------

function formatRadius(m) {
  const n = Number(m) || 0;
  return n >= 1000 ? `${Number((n / 1000).toFixed(2))} km` : `${n} m`;
}

/** Who or what a fence is for, as shown in the list. */
function fenceTarget(f) {
  if (f.scope === 'branch') {
    const b = state.branches.get(f.branch_id);
    return { name: b ? b.name : 'Branch', sub: b && b.code ? b.code : '' };
  }
  if (f.scope === 'staff') {
    const p = state.profiles.get(f.officer_id);
    return {
      name: p ? p.full_name : 'Staff member',
      sub: [p && p.employee_code, f.branch_id ? store.branchName(f.branch_id) : ''].filter(Boolean).join(' · '),
    };
  }
  const c = state.customers.get(f.customer_id);
  return { name: c ? c.name : 'Customer', sub: c && c.village ? c.village : '' };
}

function fenceTargetOptions(scope) {
  if (scope === 'branch') {
    return [...state.branches.values()].sort(byName)
      .map((b) => ({ value: b.id, label: b.code ? `${b.name} (${b.code})` : b.name }));
  }
  if (scope === 'staff') {
    return store.fieldOfficers({ ignoreFilter: true }).map((p) => ({
      value: p.id,
      label: [p.full_name, p.employee_code ? `(${p.employee_code})` : '', '-', store.branchName(p.branch_id)].filter(Boolean).join(' '),
    }));
  }
  return [...state.customers.values()].sort(byName)
    .map((c) => ({ value: c.id, label: [c.name, c.village].filter(Boolean).join(', ') }));
}

/** Where a new fence starts: the branch office, the officer's branch office, or the customer's captured spot. */
function fenceTargetPoint(scope, targetId) {
  let lat = null; let lng = null;
  if (scope === 'branch') ({ lat, lng } = state.branches.get(targetId) || {});
  if (scope === 'staff') ({ lat, lng } = state.branches.get(state.profiles.get(targetId)?.branch_id) || {});
  if (scope === 'customer') ({ lat, lng } = state.customers.get(targetId) || {});
  return isLat(lat) && isLng(lng) && lat !== null && lng !== null ? { lat, lng } : null;
}

function fencePoint() {
  const lat = numberValue(input('fence-lat'));
  const lng = numberValue(input('fence-lng'));
  return isLat(lat) && isLng(lng) ? { lat, lng } : null;
}

function fenceRadius() {
  const r = numberValue(input('fence-radius'));
  return Number.isFinite(r) && r >= 20 && r <= 200000 ? Math.round(r) : null;
}

/** Redraws the circle; with fit, moves the map so the whole fence shows. */
function drawFence(fit) {
  if (!fenceMap || !fenceMapReady) return;
  const p = fencePoint();
  const r = fenceRadius();
  setGeoJson(fenceMap, FENCE_PREVIEW, {
    type: 'FeatureCollection',
    features: p && r ? [circleFeature(p.lat, p.lng, r, { status: 'preview' })] : [],
  });
  if (fit && p && r) {
    const dLat = r / 111320;
    const dLng = r / (111320 * Math.max(Math.cos((p.lat * Math.PI) / 180), 0.1));
    fitTo(fenceMap, [[p.lng - dLng, p.lat - dLat], [p.lng + dLng, p.lat + dLat]], { maxZoom: 17, padding: 30, animate: false });
  }
}

function setFencePoint(lat, lng, fit) {
  input('fence-lat').value = lat.toFixed(6);
  input('fence-lng').value = lng.toFixed(6);
  markInvalid($('fence-lat'), false);
  markInvalid($('fence-lng'), false);
  drawFence(fit);
}

function applyFenceScope(scope, keepTarget) {
  $('fence-target-label').textContent = FENCE_TARGET_LABEL[scope];
  $('fence-radius-hint').textContent = FENCE_RADIUS_HINT[scope];
  const target = select('fence-target');
  const previous = target.value;
  fillSelect(target, fenceTargetOptions(scope));
  target.value = keepTarget && [...target.options].some((o) => o.value === previous) ? previous : '';
}

function openFence(f) {
  const form = /** @type {HTMLFormElement} */ ($('fence-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('fence-error'), '');
  $('fence-dialog-title').textContent = f ? 'Edit fence' : 'Add fence';
  input('fence-id').value = f ? f.id : '';
  const scope = f ? f.scope : (select('fence-scope-filter').value || 'branch');
  select('fence-scope').value = scope;
  applyFenceScope(scope, false);
  // What a fence is for cannot change once it exists.
  select('fence-scope').disabled = Boolean(f);
  select('fence-target').disabled = Boolean(f);
  if (f) {
    select('fence-target').value = f.scope === 'branch' ? f.branch_id : (f.scope === 'staff' ? f.officer_id : f.customer_id);
    input('fence-name').value = f.name || '';
    input('fence-radius').value = String(f.radius_m);
    input('fence-lat').value = String(f.lat);
    input('fence-lng').value = String(f.lng);
    input('fence-active').checked = f.is_active !== false;
  } else {
    input('fence-radius').value = String(FENCE_DEFAULT_RADIUS[scope]);
  }
  openDialog($('dlg-fence'));
  if (!fenceMap) {
    fenceMap = createMap($('fence-map'));
    whenReady(fenceMap).then(() => {
      addGeofenceLayers(fenceMap, FENCE_PREVIEW);
      fenceMapReady = true;
      fenceMap.on('click', (e) => setFencePoint(e.lngLat.lat, e.lngLat.lng, false));
      drawFence(true);
    });
  }
  requestAnimationFrame(() => {
    fenceMap.resize();
    drawFence(true);
  });
  (f ? $('fence-name') : $('fence-target')).focus();
}

async function saveFence() {
  const err = $('fence-error');
  setFormError(err, '');
  clearInvalid(/** @type {HTMLFormElement} */ ($('fence-form')));
  const id = input('fence-id').value;
  const scope = select('fence-scope').value;
  const targetEl = select('fence-target');
  const targetId = targetEl.value;
  const p = fencePoint();
  const radius_m = fenceRadius();
  const problems = [];
  if (!targetId) { problems.push(`the ${FENCE_TARGET_LABEL[scope].toLowerCase()}`); markInvalid(targetEl, true); }
  if (!radius_m) { problems.push('a radius between 20 and 200000 metres'); markInvalid($('fence-radius'), true); }
  if (!p) {
    problems.push('the centre (click the map or enter latitude and longitude)');
    markInvalid($('fence-lat'), !isLat(numberValue(input('fence-lat'))));
    markInvalid($('fence-lng'), !isLng(numberValue(input('fence-lng'))));
  }
  if (problems.length) {
    setFormError(err, `Please enter ${problems.join(', ')}.`);
    return;
  }
  const key = scope === 'branch' ? 'branch_id' : (scope === 'staff' ? 'officer_id' : 'customer_id');
  if (!id && [...state.fences.values()].some((x) => x.scope === scope && x[key] === targetId)) {
    markInvalid(targetEl, true);
    setFormError(err, `This ${FENCE_TARGET_LABEL[scope].toLowerCase()} already has a fence. Edit that one instead.`);
    return;
  }
  const value = {
    name: input('fence-name').value.trim() || null,
    lat: p.lat, lng: p.lng, radius_m, is_active: input('fence-active').checked,
  };
  const row = id
    ? await must(supabase.from('fences').update(value).eq('id', id).select().single(), 'Saving the fence')
    : await must(supabase.from('fences').insert({ ...value, scope, [key]: targetId }).select().single(), 'Adding the fence');
  store.upsertFence(row);
  toast({ kind: 'success', title: id ? 'Fence saved' : 'Fence added', message: `${fenceTarget(row).name}: ${formatRadius(row.radius_m)}` });
  /** @type {HTMLDialogElement} */ ($('dlg-fence')).close();
}

async function deleteFence(f) {
  const ok = await confirmDialog({
    title: 'Delete this fence?',
    message: `The ${labelFor(FENCE_SCOPE_LABELS, f.scope).toLowerCase()} fence for ${fenceTarget(f).name} will be deleted. This cannot be undone.`,
    okLabel: 'Delete',
  });
  if (!ok) return;
  await must(supabase.from('fences').delete().eq('id', f.id), 'Deleting the fence');
  store.removeFence(f.id);
  toast({ kind: 'success', title: 'Fence deleted', message: fenceTarget(f).name });
}

// ---------------------------------------------------------------------------

function wireForm(formId, saveId, errorId, save) {
  // A field stops being marked wrong as soon as it is corrected.
  for (const type of ['input', 'change']) {
    $(formId).addEventListener(type, (ev) => markInvalid(ev.target, false));
  }
  $(formId).addEventListener('submit', (ev) => {
    ev.preventDefault();
    withBusy(/** @type {HTMLButtonElement} */ ($(saveId)), save)
      .catch((e) => setFormError($(errorId), errorMessage(e)));
  });
}

export default {
  init() {
    $('masters-tabs').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-tab]');
      if (btn) showTab(btn.getAttribute('data-tab'));
    });
    $('masters-tabs').addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
      const next = TABS[(TABS.indexOf(activeTab) + (ev.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
      showTab(next);
      $(`tab-${next}`).focus();
      ev.preventDefault();
    });

    $('user-add').addEventListener('click', () => openUser(null));
    $('branch-add').addEventListener('click', () => openBranch(null));
    $('region-add').addEventListener('click', () => openRegion(null));
    $('role-add').addEventListener('click', () => openRole(null));
    $('fence-add').addEventListener('click', () => openFence(null));
    $('fence-scope-filter').addEventListener('change', render);
    $('fence-scope').addEventListener('change', () => {
      const scope = select('fence-scope').value;
      applyFenceScope(scope, false);
      input('fence-radius').value = String(FENCE_DEFAULT_RADIUS[scope]);
      drawFence(true);
    });
    $('fence-target').addEventListener('change', () => {
      // A new fence starts centred on its branch office or its customer.
      const point = fenceTargetPoint(select('fence-scope').value, select('fence-target').value);
      if (point && !input('fence-id').value) setFencePoint(point.lat, point.lng, true);
    });
    for (const id of ['fence-lat', 'fence-lng', 'fence-radius']) {
      $(id).addEventListener('input', () => drawFence(id === 'fence-radius'));
    }
    $('staff-export').addEventListener('click', exportStaff);

    const search = input('staff-search');
    search.addEventListener('input', debounce(() => {
      staffQuery = search.value.trim().toLowerCase();
      render();
    }, 150));
    $('staff-role-filter').addEventListener('change', render);
    $('user-role-select').addEventListener('change', updateRoleHint);
    $('user-branch').addEventListener('change', () => {
      // A branch brings its state with it.
      const branch = state.branches.get(select('user-branch').value);
      if (branch && branch.state) {
        fillSelect(select('user-state'), stateOptions(branch.state));
        select('user-state').value = branch.state;
      }
    });
    $('branch-region').addEventListener('change', () => {
      const region = state.regions.get(select('branch-region').value);
      if (region && region.state && !select('branch-state').value) select('branch-state').value = region.state;
    });

    wireForm('user-form', 'user-save', 'user-error', saveUser);
    wireForm('branch-form', 'branch-save', 'branch-error', saveBranch);
    wireForm('region-form', 'region-save', 'region-error', saveRegion);
    wireForm('role-form', 'role-save', 'role-error', saveRole);
    wireForm('fence-form', 'fence-save', 'fence-error', saveFence);
    for (const id of ['branch-lat', 'branch-lng']) {
      $(id).addEventListener('input', () => placeBranchPin(false));
    }

    onAction($('users-body'), (action, el) => {
      if (action !== 'edit' || !admin()) return;
      const p = state.profiles.get(userIds.get(el.closest('tr')));
      if (p) openUser(p);
    });
    $('users-body').addEventListener('change', (ev) => {
      const toggle = ev.target.closest('[data-action="toggle-active"]');
      if (!toggle || !admin()) return;
      const p = state.profiles.get(userIds.get(toggle.closest('tr')));
      if (p) toggleActive(p, toggle).catch(showError);
    });
    onAction($('branches-body'), (action, el) => {
      if (action !== 'edit' || !admin()) return;
      const b = state.branches.get(branchIds.get(el.closest('tr')));
      if (b) openBranch(b);
    });
    onAction($('regions-body'), (action, el) => {
      if (!admin()) return;
      const r = state.regions.get(regionIds.get(el.closest('tr')));
      if (!r) return;
      if (action === 'edit') openRegion(r);
      if (action === 'delete') deleteRegion(r).catch(showError);
    });
    onAction($('fences-body'), (action, el) => {
      if (!admin()) return;
      const f = state.fences.get(fenceIds.get(el.closest('tr')));
      if (!f) return;
      if (action === 'edit') openFence(f);
      if (action === 'delete') deleteFence(f).catch(showError);
    });
    onAction($('roles-body'), (action, el) => {
      if (!admin()) return;
      const r = state.roles.get(roleIds.get(el.closest('tr')));
      if (!r) return;
      if (action === 'edit') openRole(r);
      if (action === 'delete') deleteRole(r).catch(showError);
    });
  },

  show(params) {
    off = store.onMany(['profiles', 'branches', 'regions', 'roles', 'fences', 'customers', 'filter'], render);
    show($('team-loading'), false);
    // Fences and the customers they may point at load in the background.
    Promise.all([store.ensureFences(), store.ensureCustomers()]).catch(showError);
    showTab(params && params.tab ? params.tab : activeTab);
    render();
  },

  hide() {
    if (off) off();
    off = null;
    render.cancel();
  },
};
