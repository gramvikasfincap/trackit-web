// Customers: list, search, add / edit / delete, view on the live map.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must } from '../lib/supabase.js';
import {
  $, clone, fill, show, onAction, debounce, frameBatch, withBusy, setFormError, markInvalid, clearInvalid,
  confirmDialog, toast, showError, openDialog,
} from '../lib/dom.js';
import { formatDate, formatDateTime } from '../lib/tz.js';
import { isLat, isLng } from '../lib/geo.js';
import { errorMessage } from '../lib/errors.js';
import { go } from '../lib/router.js';
import { numberValue } from './shared.js';

let query = '';
let off = null;
const rowIds = new WeakMap();
const render = frameBatch(renderRows);

function renderRows() {
  const tz = store.tz();
  const q = query;
  const rows = [...state.customers.values()]
    .filter((c) => store.inFilter(c.branch_id))
    .filter((c) => !q || [c.name, c.phone, c.village].some((v) => v && String(v).toLowerCase().includes(q)))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  $('customers-body').replaceChildren(...rows.map((c) => {
    const tr = clone('tpl-customer-row');
    const has = isLat(c.lat) && isLng(c.lng) && c.lat !== null;
    fill(tr, {
      name: { text: c.name },
      phone: c.phone || null,
      village: c.village || null,
      captured_label: { text: has ? 'Yes' : 'No', attrs: { 'data-status': has ? 'visited' : 'pending' } },
      location_captured_at: { text: has && c.location_captured_at ? formatDateTime(c.location_captured_at, tz) : '' },
      created_by_name: store.profileName(c.created_by),
      created_at: formatDate(c.created_at, tz),
    });
    const viewBtn = tr.querySelector('[data-action="view-map"]');
    if (viewBtn) viewBtn.disabled = !has;
    rowIds.set(tr, c.id);
    return tr;
  }));
  show($('customers-empty'), rows.length === 0);
}

function openForm(c) {
  const form = /** @type {HTMLFormElement} */ ($('customer-form'));
  form.reset();
  clearInvalid(form);
  setFormError($('customer-error'), '');
  $('customer-dialog-title').textContent = c ? 'Edit customer' : 'Add customer';
  /** @type {HTMLInputElement} */ ($('customer-id')).value = c ? c.id : '';
  /** @type {HTMLInputElement} */ ($('customer-name')).value = c ? c.name : '';
  /** @type {HTMLInputElement} */ ($('customer-phone')).value = c ? c.phone || '' : '';
  /** @type {HTMLInputElement} */ ($('customer-village')).value = c ? c.village || '' : '';
  /** @type {HTMLInputElement} */ ($('customer-lat')).value = c && c.lat !== null ? String(c.lat) : '';
  /** @type {HTMLInputElement} */ ($('customer-lng')).value = c && c.lng !== null ? String(c.lng) : '';
  openDialog($('dlg-customer'));
  $('customer-name').focus();
}

async function save() {
  const err = $('customer-error');
  setFormError(err, '');
  const form = /** @type {HTMLFormElement} */ ($('customer-form'));
  clearInvalid(form);
  const id = /** @type {HTMLInputElement} */ ($('customer-id')).value;
  const nameEl = /** @type {HTMLInputElement} */ ($('customer-name'));
  const latEl = /** @type {HTMLInputElement} */ ($('customer-lat'));
  const lngEl = /** @type {HTMLInputElement} */ ($('customer-lng'));
  const name = nameEl.value.trim();
  const phone = /** @type {HTMLInputElement} */ ($('customer-phone')).value.trim();
  const village = /** @type {HTMLInputElement} */ ($('customer-village')).value.trim();
  const latRaw = latEl.value.trim();
  const lngRaw = lngEl.value.trim();
  const lat = numberValue(latEl);
  const lng = numberValue(lngEl);

  if (!name) {
    markInvalid(nameEl, true);
    setFormError(err, 'Enter the customer name.');
    return;
  }
  const hasLoc = Boolean(latRaw || lngRaw);
  if (hasLoc && (!isLat(lat) || !isLng(lng))) {
    markInvalid(latEl, !isLat(lat));
    markInvalid(lngEl, !isLng(lng));
    setFormError(err, 'Enter both latitude (-90 to 90) and longitude (-180 to 180), or leave both empty.');
    return;
  }

  /** @type {Record<string, any>} */
  const value = {
    name,
    phone: phone || null,
    village: village || null,
    lat: hasLoc ? lat : null,
    lng: hasLoc ? lng : null,
  };

  if (id) {
    const before = state.customers.get(id);
    if (!hasLoc) value.location_captured_at = null;
    else if (!before || before.lat !== lat || before.lng !== lng || !before.location_captured_at) {
      value.location_captured_at = new Date().toISOString();
    }
    const row = await must(supabase.from('customers').update(value).eq('id', id).select().single(), 'Saving the customer');
    store.applyLocal('customers', 'UPDATE', row);
    toast({ kind: 'success', title: 'Customer saved', message: row.name });
  } else {
    if (state.me.role === 'admin') {
      // Admins have no branch of their own: use the branch picked in the filter.
      value.branch_id = state.branchFilter || null;
    }
    const row = await must(supabase.from('customers').insert(value).select().single(), 'Adding the customer');
    store.applyLocal('customers', 'INSERT', row);
    toast({
      kind: 'success',
      title: 'Customer added',
      message: !row.branch_id ? 'No branch is set: choose a branch in the top filter before adding, so officers can see it.' : row.name,
    });
  }
  /** @type {HTMLDialogElement} */ ($('dlg-customer')).close();
}

async function remove(c) {
  const ok = await confirmDialog({
    title: 'Delete this customer?',
    message: `${c.name} will be deleted. Visits keep their record but lose the link to the customer. This cannot be undone.`,
    okLabel: 'Delete',
  });
  if (!ok) return;
  await must(supabase.from('customers').delete().eq('id', c.id), 'Deleting the customer');
  store.applyLocal('customers', 'DELETE', null, { id: c.id });
  toast({ kind: 'success', title: 'Customer deleted' });
}

export default {
  init() {
    const search = /** @type {HTMLInputElement} */ ($('customers-search'));
    search.addEventListener('input', debounce(() => {
      query = search.value.trim().toLowerCase();
      render();
    }, 150));
    $('customer-add').addEventListener('click', () => openForm(null));
    $('customer-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('customer-save')), save)
        .catch((e) => setFormError($('customer-error'), errorMessage(e)));
    });
    onAction($('customers-body'), async (action, el) => {
      const c = state.customers.get(rowIds.get(el.closest('tr')));
      if (!c) return;
      if (action === 'edit') openForm(c);
      if (action === 'delete') await withBusy(/** @type {HTMLButtonElement} */ (el), () => remove(c));
      if (action === 'view-map') {
        if (isLat(c.lat) && isLng(c.lng) && c.lat !== null) go('live', { customer: c.id });
        else toast({ kind: 'info', title: 'Location not captured yet' });
      }
    });
  },

  async show() {
    off = store.onMany(['customers', 'filter', 'profiles', 'resync'], render);
    const loading = $('customers-loading');
    show(loading, !store.isLoaded('customers'));
    try {
      await store.ensureCustomers();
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
