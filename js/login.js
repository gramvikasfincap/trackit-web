// Sign-in page (index.html).

import { supabase, isConfigured } from './lib/supabase.js';
import { $, setBusy, setFormError, markInvalid, field } from './lib/dom.js';
import { errorMessage } from './lib/errors.js';

const MESSAGE_KEY = 'trackit:login-message';
const WEB_ROLES = ['admin', 'branch_manager'];

const form = /** @type {HTMLFormElement} */ ($('login-form'));
const email = /** @type {HTMLInputElement} */ ($('login-email'));
const password = /** @type {HTMLInputElement} */ ($('login-password'));
const submit = /** @type {HTMLButtonElement} */ ($('login-submit'));
const errorBox = $('login-error');
const submitLabel = submit ? field(submit, 'label') : null;

function setLabel(text) {
  if (submitLabel) submitLabel.textContent = text;
}

function disableForm() {
  for (const el of form.elements) /** @type {HTMLInputElement} */ (el).disabled = true;
}

/** Checks the profile; signs out users who may not use the website. */
async function checkProfile(userId) {
  const { data, error } = await supabase.from('profiles').select('role, is_active').eq('id', userId).maybeSingle();
  if (error) throw error;
  if (!data) return 'Your account has no TRACKIT profile yet. Ask an admin to set it up.';
  if (!data.is_active) return 'Your account is inactive. Ask an admin to activate it.';
  if (!WEB_ROLES.includes(data.role)) {
    return 'Field officers use the TRACKIT mobile app. This website is for admins and branch managers.';
  }
  return null;
}

async function start() {
  if (!form) return;
  if (!isConfigured() || !supabase) {
    setFormError(errorBox, isConfigured()
      ? 'The sign-in library did not load. Check the internet connection and reload the page.'
      : 'TRACKIT is not configured yet: add the Supabase URL and publishable key in js/config.js.');
    disableForm();
    return;
  }

  const stored = sessionStorage.getItem(MESSAGE_KEY);
  if (stored) {
    sessionStorage.removeItem(MESSAGE_KEY);
    setFormError(errorBox, stored);
  }

  const { data } = await supabase.auth.getSession();
  if (data && data.session) {
    location.replace('app.html');
    return;
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (submit.getAttribute('aria-busy') === 'true') return;
    setFormError(errorBox, '');
    const mail = email.value.trim();
    const pass = password.value;
    const mailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail);
    markInvalid(email, !mailOk);
    markInvalid(password, pass.length < 6);
    if (!mailOk) {
      setFormError(errorBox, 'Enter a valid email address.');
      email.focus();
      return;
    }
    if (pass.length < 6) {
      setFormError(errorBox, 'Enter your password (at least 6 characters).');
      password.focus();
      return;
    }

    setBusy(submit, true);
    setLabel('Signing in...');
    try {
      const { data: auth, error } = await supabase.auth.signInWithPassword({ email: mail, password: pass });
      if (error) {
        const invalid = error.code === 'invalid_credentials' || /invalid login credentials/i.test(error.message || '');
        setFormError(errorBox, invalid ? 'Wrong email or password.' : errorMessage(error));
        return;
      }
      const problem = await checkProfile(auth.user.id);
      if (problem) {
        await supabase.auth.signOut();
        setFormError(errorBox, problem);
        return;
      }
      location.replace('app.html');
    } catch (err) {
      setFormError(errorBox, errorMessage(err));
    } finally {
      setBusy(submit, false);
      setLabel('Sign in');
    }
  });

  email.addEventListener('input', () => markInvalid(email, false));
  password.addEventListener('input', () => markInvalid(password, false));
}

start().catch((err) => setFormError(errorBox, errorMessage(err)));
