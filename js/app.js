// Console entry point (app.html): session check, shell, router, realtime.

import { supabase, isConfigured, must } from './lib/supabase.js';
import { $, clone, fill, field, fillSelect, toast, showError, wireDialogCloseButtons } from './lib/dom.js';
import { ROLE_LABELS, initials, labelFor } from './lib/format.js';
import { startRouter, stopRouter } from './lib/router.js';
import * as store from './store.js';
import { branchOptions, toastKindFor } from './views/shared.js';

import dashboard from './views/dashboard.js';
import live from './views/live.js';
import replay from './views/replay.js';
import tasks from './views/tasks.js';
import visits from './views/visits.js';
import customers from './views/customers.js';
import alerts from './views/alerts.js';
import reports from './views/reports.js';
import team from './views/team.js';
import settings from './views/settings.js';

const MESSAGE_KEY = 'trackit:login-message';
const WEB_ROLES = ['admin', 'branch_manager'];

const VIEWS = {
  dashboard: { title: 'Dashboard', module: dashboard },
  live: { title: 'Live Customers & Tracking', module: live },
  replay: { title: 'Route Replay', module: replay },
  tasks: { title: 'Daily Tasks & Geofencing', module: tasks },
  visits: { title: 'Visits', module: visits },
  customers: { title: 'Customers', module: customers },
  alerts: { title: 'Alerts', module: alerts },
  reports: { title: 'Reports', module: reports },
  team: { title: 'Staff & Masters', module: team },
  settings: { title: 'Settings', module: settings },
  forbidden: { title: 'No access', module: {} },
};

let signingOut = false;

/** Replaces the splash with an error panel (tpl-error). */
function showFatal(title, message, retry = true) {
  const splash = $('app-loading');
  if (!splash) return;
  const panel = clone('tpl-error');
  fill(panel, { title: { text: title }, message: { text: message } });
  const btn = panel.querySelector('[data-action="retry"]');
  if (btn) {
    if (retry) btn.addEventListener('click', () => location.reload());
    else btn.hidden = true;
  }
  splash.classList.remove('is-loading');
  splash.classList.add('is-error');
  splash.replaceChildren(panel);
  splash.hidden = false;
  const shell = $('app-shell');
  if (shell) shell.hidden = true;
}

function toLogin(message) {
  if (message) sessionStorage.setItem(MESSAGE_KEY, message);
  location.replace('index.html');
}

async function signOut() {
  if (signingOut) return;
  signingOut = true;
  stopRouter();
  await store.disconnect();
  try {
    await supabase.auth.signOut();
  } catch (err) {
    console.warn(err);
  }
  toLogin();
}

function applyRoleVisibility(role) {
  for (const el of document.querySelectorAll('[data-roles]')) {
    if (el.hasAttribute('data-view')) continue; // the router handles views
    const roles = (el.getAttribute('data-roles') || '').split(/\s+/);
    el.hidden = !roles.includes(role);
  }
}

function renderUser(me) {
  const name = $('user-name');
  if (name) name.textContent = me.full_name || 'User';
  const ini = $('user-initials');
  if (ini) ini.textContent = initials(me.full_name);
  const chip = $('user-role');
  if (chip) {
    chip.textContent = labelFor(ROLE_LABELS, me.role);
    chip.setAttribute('data-role', me.role);
  }
}

function renderConn(value) {
  const ind = $('conn-indicator');
  const label = $('conn-label');
  if (!ind || !label) return;
  ind.setAttribute('data-status', value);
  ind.classList.toggle('is-success', value === 'on');
  ind.classList.toggle('is-error', value === 'off');
  ind.classList.toggle('is-loading', value === 'connecting');
  label.textContent = value === 'on' ? 'Live' : value === 'off' ? 'Offline - reconnecting' : 'Connecting...';
}

function renderUnread() {
  const n = store.unreadAlertCount();
  const text = n > 99 ? '99+' : String(n);
  const bell = $('bell-count');
  if (bell) {
    bell.textContent = text;
    bell.hidden = n === 0;
  }
  const badge = $('nav-alerts-badge');
  if (badge) {
    const c = field(badge, 'count');
    if (c) c.textContent = text;
    badge.hidden = n === 0;
  }
  const bellLink = $('alerts-bell');
  if (bellLink) bellLink.setAttribute('aria-label', n ? `Alerts, ${n} unread` : 'Alerts');
}

function setupBranchFilter() {
  const select = /** @type {HTMLSelectElement|null} */ ($('branch-filter'));
  if (!select) return;
  const refill = () => fillSelect(select, branchOptions());
  refill();
  store.on('branches', refill);
  select.addEventListener('change', () => store.setBranchFilter(select.value));
}

async function boot() {
  if (!isConfigured()) {
    showFatal('TRACKIT is not configured', 'Add the Supabase project URL and publishable key in js/config.js, then reload.', false);
    return;
  }
  if (!supabase || !globalThis.maplibregl) {
    showFatal('Could not load the page', 'A required library did not load. Check the internet connection and try again.');
    return;
  }

  const { data: sess } = await supabase.auth.getSession();
  if (!sess || !sess.session) {
    toLogin();
    return;
  }
  const userId = sess.session.user.id;

  const me = await must(supabase.from('profiles').select('*').eq('id', userId).maybeSingle(), 'Loading your profile');
  if (!me || !me.is_active || !WEB_ROLES.includes(me.role)) {
    await supabase.auth.signOut();
    toLogin(!me
      ? 'Your account has no TRACKIT profile yet. Ask an admin to set it up.'
      : !me.is_active
        ? 'Your account is inactive. Ask an admin to activate it.'
        : 'Field officers use the TRACKIT mobile app. This website is for admins and branch managers.');
    return;
  }

  await store.init(me);

  wireDialogCloseButtons();
  renderUser(me);
  applyRoleVisibility(me.role);
  if (me.role === 'admin') setupBranchFilter();
  $('sign-out')?.addEventListener('click', () => { signOut(); });

  store.on('conn', renderConn);
  renderConn(store.state.conn);
  store.onMany(['alerts', 'alert-new', 'resync'], renderUnread);
  store.on('alert-new', (a) => {
    toast({ kind: toastKindFor(a.severity), title: a.title, message: a.message, timeout: a.severity === 'critical' ? 15000 : 8000 });
  });

  store.connect();
  store.startTicker();
  store.ensureAlerts().then(renderUnread).catch(showError);

  supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT' && !signingOut) {
      signingOut = true;
      stopRouter();
      store.disconnect().finally(() => toLogin('You have been signed out.'));
    }
  });

  const splash = $('app-loading');
  if (splash) splash.hidden = true;
  const shell = $('app-shell');
  if (shell) shell.hidden = false;

  startRouter(VIEWS, me.role);
}

window.addEventListener('unhandledrejection', (ev) => {
  ev.preventDefault();
  showError(ev.reason);
});

boot().catch((err) => {
  console.error(err);
  showFatal('Could not start TRACKIT', err && err.message ? err.message : String(err));
});
