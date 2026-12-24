// Settings (admin): the single app_settings row, validated like the SQL
// check constraints.

import * as store from '../store.js';
import { state } from '../store.js';
import { supabase, must } from '../lib/supabase.js';
import { $, show, withBusy, setFormError, markInvalid, clearInvalid, toast, showError } from '../lib/dom.js';
import { isValidTimeZone } from '../lib/tz.js';
import { errorMessage } from '../lib/errors.js';

/** input id -> [column, min, max] (integers) */
const NUMBERS = {
  'set-allowed-break': ['allowed_break_minutes', 0, 600],
  'set-idle-radius': ['idle_radius_m', 20, 1000],
  'set-idle-min': ['idle_min_minutes', 3, 240],
  'set-geofence-radius': ['default_geofence_radius_m', 20, 60000],
  'set-branch-radius': ['branch_radius_m', 20, 5000],
  'set-gathering-radius': ['gathering_radius_m', 10, 1000],
  'set-gathering-minutes': ['gathering_min_minutes', 1, 240],
  'set-gathering-officers': ['gathering_min_officers', 2, 20],
  'set-signal-timeout': ['signal_timeout_minutes', 2, 120],
};

const LABELS = {
  'set-allowed-break': 'Allowed break',
  'set-idle-radius': 'Idle radius',
  'set-idle-min': 'Idle time',
  'set-geofence-radius': 'Default geofence radius',
  'set-branch-radius': 'Branch office radius',
  'set-gathering-radius': 'Gathering radius',
  'set-gathering-minutes': 'Gathering time',
  'set-gathering-officers': 'Officers needed',
  'set-signal-timeout': 'Signal timeout',
};

const input = (id) => /** @type {HTMLInputElement} */ ($(id));
const hhmm = (t) => String(t || '').slice(0, 5);

function fillForm() {
  const s = state.settings;
  const form = /** @type {HTMLFormElement} */ ($('settings-form'));
  clearInvalid(form);
  setFormError($('settings-error'), '');
  input('set-timezone').value = s.timezone || 'Asia/Kolkata';
  input('set-office-start').value = hhmm(s.office_start);
  input('set-office-end').value = hhmm(s.office_end);
  for (const [id, [col]] of Object.entries(NUMBERS)) input(id).value = String(s[col] ?? '');
}

function validate() {
  const problems = [];
  const value = {};
  const tzEl = input('set-timezone');
  const tz = tzEl.value.trim();
  if (!isValidTimeZone(tz)) {
    problems.push('Timezone must be a valid name such as Asia/Kolkata.');
    markInvalid(tzEl, true);
  }
  value.timezone = tz;
  const start = input('set-office-start').value;
  const end = input('set-office-end').value;
  if (!/^\d{2}:\d{2}/.test(start)) { problems.push('Enter the office start time.'); markInvalid(input('set-office-start'), true); }
  if (!/^\d{2}:\d{2}/.test(end)) { problems.push('Enter the office end time.'); markInvalid(input('set-office-end'), true); }
  if (start && end && start >= end) {
    problems.push('Office end must be after office start.');
    markInvalid(input('set-office-end'), true);
  }
  value.office_start = start;
  value.office_end = end;
  for (const [id, [col, min, max]] of Object.entries(NUMBERS)) {
    const el = input(id);
    const n = Number(el.value);
    if (el.value.trim() === '' || !Number.isInteger(n) || n < min || n > max) {
      problems.push(`${LABELS[id]} must be a whole number from ${min} to ${max}.`);
      markInvalid(el, true);
    }
    value[col] = n;
  }
  return { problems, value };
}

async function save() {
  const form = /** @type {HTMLFormElement} */ ($('settings-form'));
  clearInvalid(form);
  setFormError($('settings-error'), '');
  const { problems, value } = validate();
  if (problems.length) {
    setFormError($('settings-error'), problems.join(' '));
    return;
  }
  const row = await must(
    supabase.from('app_settings').update({ ...value, updated_at: new Date().toISOString() }).eq('id', true).select().single(),
    'Saving settings',
  );
  store.setSettings(row);
  fillForm();
  toast({ kind: 'success', title: 'Settings saved', message: 'New rules apply from the next minute.' });
}

export default {
  init() {
    $('settings-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy(/** @type {HTMLButtonElement} */ ($('settings-save')), save)
        .catch((e) => setFormError($('settings-error'), errorMessage(e)));
    });
    $('settings-reset').addEventListener('click', fillForm);
    for (const el of $('settings-form').querySelectorAll('input')) {
      el.addEventListener('input', () => markInvalid(el, false));
    }
  },

  async show() {
    show($('settings-loading'), true);
    try {
      await store.loadSettings();
    } catch (err) {
      showError(err);
    } finally {
      show($('settings-loading'), false);
    }
    fillForm();
  },

  hide() {},
};
