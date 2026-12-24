// DOM helpers. Everything rendered from data comes from <template> clones
// filled with textContent; no HTML strings anywhere.

import { errorMessage } from './errors.js';

/** @param {string} id */
export const $ = (id) => document.getElementById(id);

/**
 * Element by id that must exist.
 * @param {string} id
 * @returns {any}
 */
export function req(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

/**
 * Deep clone of a template's first element.
 * @param {string} id template id
 * @returns {any}
 */
export function clone(id) {
  const tpl = /** @type {HTMLTemplateElement|null} */ (document.getElementById(id));
  if (!tpl || !tpl.content || !tpl.content.firstElementChild) throw new Error(`Missing template #${id}`);
  return tpl.content.firstElementChild.cloneNode(true);
}

/**
 * All elements in root (including root) with data-field="name".
 * @param {Element} root
 * @param {string} name
 * @returns {any[]}
 */
export function fields(root, name) {
  const out = [];
  if (root.matches && root.matches(`[data-field="${name}"]`)) out.push(root);
  out.push(...root.querySelectorAll(`[data-field="${name}"]`));
  return out;
}

/** First data-field element, or null. */
export function field(root, name) {
  return fields(root, name)[0] || null;
}

/**
 * Fills data-field elements. A value can be:
 * - string / number: textContent (null shows "-", undefined is skipped)
 * - object: { text, datetime, href, src, value, hidden, checked, attrs }
 * @param {Element} root
 * @param {Record<string, any>} data
 */
export function fill(root, data) {
  for (const [name, value] of Object.entries(data)) {
    if (value === undefined) continue;
    for (const el of fields(root, name)) setField(el, value);
  }
  return root;
}

function setField(el, value) {
  if (value === null || typeof value !== 'object') {
    const text = value === null || value === '' ? '-' : String(value);
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      el.value = value === null ? '' : String(value);
    } else {
      el.textContent = text;
    }
    return;
  }
  if ('text' in value) el.textContent = value.text === null || value.text === undefined ? '' : String(value.text);
  if ('value' in value) el.value = value.value === null || value.value === undefined ? '' : String(value.value);
  if ('datetime' in value) {
    if (value.datetime) el.setAttribute('datetime', value.datetime); else el.removeAttribute('datetime');
  }
  if ('href' in value) el.setAttribute('href', value.href);
  if ('src' in value) el.setAttribute('src', value.src);
  if ('checked' in value) el.checked = Boolean(value.checked);
  if ('hidden' in value) el.hidden = Boolean(value.hidden);
  if (value.attrs) setAttrs(el, value.attrs);
}

/**
 * Sets or removes attributes (null/undefined/false removes).
 * @param {Element} el
 * @param {Record<string, any>} attrs
 */
export function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) el.removeAttribute(k);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

/** Shows or hides with the hidden attribute. */
export function show(el, visible) {
  if (el) el.hidden = !visible;
}

/**
 * Busy state for a button: aria-busy, disabled and is-loading.
 * @param {HTMLButtonElement|null} btn
 * @param {boolean} busy
 */
export function setBusy(btn, busy) {
  if (!btn) return;
  btn.disabled = busy;
  btn.classList.toggle('is-loading', busy);
  if (busy) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
}

/**
 * Runs an async action with the button busy; ignores clicks while running.
 * @param {HTMLButtonElement|null} btn
 * @param {() => Promise<any>} fn
 */
export async function withBusy(btn, fn) {
  if (btn && btn.getAttribute('aria-busy') === 'true') return undefined;
  setBusy(btn, true);
  try {
    return await fn();
  } finally {
    setBusy(btn, false);
  }
}

/**
 * Refills a select from tpl-option, keeping its static first option and the
 * current value when it is still present.
 * @param {HTMLSelectElement} select
 * @param {Array<{value: string, label: string}>} items
 */
export function fillSelect(select, items) {
  const previous = select.value;
  while (select.options.length > 1) select.remove(1);
  for (const item of items) {
    const opt = clone('tpl-option');
    opt.value = item.value;
    opt.textContent = item.label;
    select.append(opt);
  }
  if ([...select.options].some((o) => o.value === previous)) select.value = previous;
  else select.selectedIndex = 0;
}

/** Inline form error message (hidden when empty). */
export function setFormError(el, message) {
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

/** Marks an input invalid with is-error and aria-invalid. */
export function markInvalid(input, invalid) {
  if (!input) return;
  input.classList.toggle('is-error', invalid);
  if (invalid) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
}

/** Clears is-error marks inside a form. */
export function clearInvalid(form) {
  for (const el of form.querySelectorAll('[aria-invalid="true"]')) markInvalid(el, false);
}

/**
 * Click delegation on [data-action] inside root.
 * @param {Element} root
 * @param {(action: string, el: HTMLElement, ev: MouseEvent) => any} handler
 */
export function onAction(root, handler) {
  root.addEventListener('click', (ev) => {
    const target = /** @type {Element} */ (ev.target);
    const el = target && target.closest ? target.closest('[data-action]') : null;
    if (!el || !root.contains(el)) return;
    Promise.resolve()
      .then(() => handler(el.getAttribute('data-action'), /** @type {HTMLElement} */ (el), ev))
      .catch(showError);
  });
}

/** Wraps an async handler so errors become toasts, never unhandled rejections. */
export function guard(fn) {
  return (...args) => {
    Promise.resolve().then(() => fn(...args)).catch(showError);
  };
}

/** Debounce. */
export function debounce(fn, ms) {
  let t = 0;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

/** Coalesces calls into one per animation frame. */
export function frameBatch(fn) {
  let id = 0;
  const wrapped = () => {
    if (id) return;
    id = requestAnimationFrame(() => {
      id = 0;
      try {
        fn();
      } catch (err) {
        showError(err);
      }
    });
  };
  wrapped.cancel = () => {
    if (id) cancelAnimationFrame(id);
    id = 0;
  };
  return wrapped;
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

const MAX_TOASTS = 5;

/**
 * @param {{kind?: 'info'|'success'|'warning'|'error', title: string, message?: string, timeout?: number}} opts
 */
export function toast(opts) {
  const stack = $('toast-container');
  if (!stack) {
    console.warn(opts.title, opts.message || '');
    return;
  }
  const el = clone('tpl-toast');
  const kind = opts.kind || 'info';
  el.setAttribute('data-kind', kind);
  if (kind === 'error') el.setAttribute('role', 'alert');
  fill(el, { title: { text: opts.title }, message: { text: opts.message || '' } });
  const msg = field(el, 'message');
  if (msg) msg.hidden = !opts.message;
  const remove = () => {
    clearTimeout(timer);
    el.remove();
  };
  const dismiss = el.querySelector('[data-action="dismiss"]');
  if (dismiss) dismiss.addEventListener('click', remove);
  const timeout = opts.timeout ?? (kind === 'error' ? 10000 : 6000);
  const timer = timeout > 0 ? setTimeout(remove, timeout) : 0;
  stack.append(el);
  while (stack.children.length > MAX_TOASTS) stack.firstElementChild.remove();
}

/** Error toast from any error value. */
export function showError(err) {
  console.error(err);
  toast({ kind: 'error', title: 'Something went wrong', message: errorMessage(err) });
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

/**
 * Confirmation using #dlg-confirm.
 * @param {{title?: string, message: string, okLabel?: string}} opts
 * @returns {Promise<boolean>}
 */
export function confirmDialog(opts) {
  const dlg = /** @type {HTMLDialogElement|null} */ ($('dlg-confirm'));
  if (!dlg || typeof dlg.showModal !== 'function') {
    return Promise.resolve(window.confirm(opts.message));
  }
  req('confirm-title').textContent = opts.title || 'Are you sure?';
  req('confirm-message').textContent = opts.message;
  req('confirm-ok').textContent = opts.okLabel || 'Confirm';
  dlg.returnValue = '';
  return new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve(dlg.returnValue === 'confirm');
    };
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    req('confirm-cancel').focus();
  });
}

/** Wires every [data-action="close"] inside dialogs to close its dialog. */
export function wireDialogCloseButtons() {
  document.addEventListener('click', (ev) => {
    const target = /** @type {Element} */ (ev.target);
    const btn = target && target.closest ? target.closest('dialog [data-action="close"]') : null;
    if (!btn) return;
    const dlg = btn.closest('dialog');
    if (!dlg) return;
    ev.preventDefault();
    dlg.close('close');
  });
}

/** Opens a dialog as modal. */
export function openDialog(dlg) {
  if (!dlg.open) dlg.showModal();
}
