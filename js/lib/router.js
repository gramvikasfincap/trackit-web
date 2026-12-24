// Hash router: #view or #view?key=value. Each view module exposes
// init() (once), show(params) and hide().

import { $, showError } from './dom.js';

/**
 * @typedef {{init?: () => any, show?: (params: Record<string,string>) => any, hide?: () => any}} ViewModule
 * @typedef {{title: string, module: ViewModule}} ViewDef
 */

/** @type {Record<string, ViewDef>} */
let views = {};
let role = '';
/** @type {string|null} */
let current = null;
const inited = new Set();
let started = false;

/** Parses location.hash into a view name and params. */
export function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#/, '');
  const [name, qs] = raw.split('?');
  const params = Object.fromEntries(new URLSearchParams(qs || ''));
  return { name: name || 'dashboard', params };
}

/**
 * Navigates to a view (updates the hash).
 * @param {string} name
 * @param {Record<string, string|number|null|undefined>} [params]
 */
export function go(name, params) {
  const clean = Object.entries(params || {}).filter(([, v]) => v !== null && v !== undefined && v !== '');
  const qs = new URLSearchParams(clean.map(([k, v]) => [k, String(v)])).toString();
  const hash = `#${name}${qs ? `?${qs}` : ''}`;
  if (location.hash === hash) route();
  else location.hash = hash;
}

/** Name of the view on screen. */
export function currentView() {
  return current;
}

function allowed(section) {
  const roles = section.getAttribute('data-roles');
  return !roles || roles.split(/\s+/).includes(role);
}

function setNav(name) {
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.getAttribute('data-nav') === name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

async function route() {
  // A dialog belongs to the view it was opened from (e.g. browser Back while
  // a report is open), so it must not stay up over the next view.
  for (const dlg of document.querySelectorAll('dialog[open]')) {
    /** @type {HTMLDialogElement} */ (dlg).close();
  }
  const { name, params } = parseHash();
  let target = views[name] ? name : 'forbidden';
  let section = $(`view-${target}`);
  if (!section || !allowed(section)) {
    target = 'forbidden';
    section = $('view-forbidden');
  }

  if (current && current !== target) {
    try {
      views[current]?.module.hide?.();
    } catch (err) {
      console.error(err);
    }
  }

  for (const s of document.querySelectorAll('[data-view]')) {
    s.hidden = s !== section;
  }
  const def = views[target];
  const title = $('view-title');
  if (title) title.textContent = def ? def.title : 'No access';
  document.title = `${def ? def.title : 'No access'} - TRACKIT`;
  setNav(target);
  closeDrawer();
  current = target;

  if (!def) return;
  try {
    if (!inited.has(target)) {
      inited.add(target);
      await def.module.init?.();
    }
    if (current === target) await def.module.show?.(params);
  } catch (err) {
    showError(err);
  }
}

// ---------------------------------------------------------------------------
// Mobile drawer
// ---------------------------------------------------------------------------

function openDrawer() {
  $('sidebar')?.classList.add('is-open');
  const backdrop = $('sidebar-backdrop');
  if (backdrop) backdrop.hidden = false;
  $('menu-toggle')?.setAttribute('aria-expanded', 'true');
}

export function closeDrawer() {
  $('sidebar')?.classList.remove('is-open');
  const backdrop = $('sidebar-backdrop');
  if (backdrop) backdrop.hidden = true;
  $('menu-toggle')?.setAttribute('aria-expanded', 'false');
}

function wireDrawer() {
  $('menu-toggle')?.addEventListener('click', () => {
    if ($('sidebar')?.classList.contains('is-open')) closeDrawer(); else openDrawer();
  });
  $('sidebar-close')?.addEventListener('click', closeDrawer);
  $('sidebar-backdrop')?.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && $('sidebar')?.classList.contains('is-open')) closeDrawer();
  });
}

/**
 * Starts routing.
 * @param {Record<string, ViewDef>} defs
 * @param {string} userRole
 */
export function startRouter(defs, userRole) {
  views = defs;
  role = userRole;
  if (started) return;
  started = true;
  wireDrawer();
  window.addEventListener('hashchange', () => { route(); });
  route();
}

/** Hides the current view (sign out). */
export function stopRouter() {
  if (current) {
    try {
      views[current]?.module.hide?.();
    } catch (err) {
      console.error(err);
    }
  }
  current = null;
}
