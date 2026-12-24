// In-memory cache kept current by ONE Supabase Realtime channel.
// Each dataset is fetched once when first needed; after that the database
// pushes changes (postgres_changes). Nothing here polls the database.

import { supabase, must, fetchAll } from './lib/supabase.js';
import { localDateString, msUntilNextLocalDay } from './lib/tz.js';

const REALTIME_TABLES = ['officer_live', 'alerts', 'customers', 'tasks', 'visits', 'duty_sessions', 'breaks'];

const DEFAULT_SETTINGS = Object.freeze({
  id: true,
  timezone: 'Asia/Kolkata',
  office_start: '09:00:00',
  office_end: '18:00:00',
  allowed_break_minutes: 60,
  default_geofence_radius_m: 60,
  gathering_radius_m: 50,
  gathering_min_minutes: 15,
  gathering_min_officers: 3,
  signal_timeout_minutes: 5,
  idle_radius_m: 75,
  idle_min_minutes: 10,
  branch_radius_m: 150,
});

export const state = {
  /** @type {any} signed-in profile */
  me: null,
  /** @type {any} */
  settings: { ...DEFAULT_SETTINGS },
  /** @type {Map<string, any>} */
  branches: new Map(),
  /** @type {Map<string, any>} */
  profiles: new Map(),
  /** @type {Map<string, any>} region master */
  regions: new Map(),
  /** @type {Map<string, any>} role master */
  roles: new Map(),
  /** @type {Map<string, any>} fencing master (loaded when first needed) */
  fences: new Map(),
  /** @type {Map<string, any>} officer_id -> officer_live */
  live: new Map(),
  /** @type {Map<string, any>} officer_id -> today's duty_sessions row */
  sessions: new Map(),
  /** @type {Map<string, any>} id -> today's task */
  tasks: new Map(),
  /** @type {Map<string, any>} */
  customers: new Map(),
  /** @type {Map<string, any>} */
  alerts: new Map(),
  /** YYYY-MM-DD in the office timezone */
  today: '',
  /** admin branch filter ('' = all) */
  branchFilter: '',
  /** 'connecting' | 'on' | 'off' */
  conn: 'connecting',
};

/** @type {Record<string, Promise<void>|null>} */
const loading = { live: null, customers: null, alerts: null };
const loaded = { live: false, customers: false, alerts: false };

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** @type {Map<string, Set<Function>>} */
const listeners = new Map();

/**
 * Subscribes to a store event. Returns an unsubscribe function.
 * Events: officer_live, duty_sessions, tasks, customers, alerts, alert-new,
 * visits, breaks, profiles, branches, regions, roles, fences, settings, filter, conn, resync, day, tick.
 * @param {string} event
 * @param {(payload?: any) => void} fn
 */
export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event)?.delete(fn);
}

/** @param {string} event @param {any} [payload] */
export function emit(event, payload) {
  const set = listeners.get(event);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn(payload);
    } catch (err) {
      console.error(`Listener for ${event} failed`, err);
    }
  }
}

/** Subscribes to several events with one handler; returns one unsubscribe. */
export function onMany(events, fn) {
  const offs = events.map((e) => on(e, fn));
  return () => offs.forEach((off) => off());
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

export function tz() {
  return state.settings?.timezone || DEFAULT_SETTINGS.timezone;
}

export function isAdmin() {
  return state.me?.role === 'admin';
}

/** True when a row's branch passes the admin branch filter. */
export function inFilter(branchId) {
  return !state.branchFilter || branchId === state.branchFilter;
}

export function setBranchFilter(value) {
  state.branchFilter = value || '';
  emit('filter');
}

export function profileName(id) {
  if (!id) return '-';
  return state.profiles.get(id)?.full_name || '-';
}

export function branchName(id) {
  if (!id) return '-';
  return state.branches.get(id)?.name || '-';
}

export function regionName(id) {
  return state.regions.get(id)?.name || '-';
}

/** Name of a staff member's role from the role master (falls back to the access level). */
export function roleName(profile) {
  const role = profile ? state.roles.get(profile.role_id) : null;
  if (role) return role.name;
  const builtIn = [...state.roles.values()].find((r) => r.is_system && profile && r.access === profile.role);
  return builtIn ? builtIn.name : '-';
}

export function officerBranchId(officerId) {
  return state.profiles.get(officerId)?.branch_id || null;
}

/**
 * Field officers, sorted by name, honouring the branch filter.
 * @param {{includeInactive?: boolean, ignoreFilter?: boolean}} [opts]
 */
export function fieldOfficers(opts = {}) {
  return [...state.profiles.values()]
    .filter((p) => p.role === 'field_officer'
      && (opts.includeInactive || p.is_active)
      && (opts.ignoreFilter || inFilter(p.branch_id)))
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
}

/** Branch managers of a branch. */
export function managersOf(branchId) {
  return [...state.profiles.values()]
    .filter((p) => p.role === 'branch_manager' && p.is_active && p.branch_id === branchId)
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
}

/** Who an alert is about: the officer, or the names stored on a gathering. */
export function alertPeople(a) {
  if (a.officer_id) return profileName(a.officer_id);
  if (a.data && typeof a.data.names === 'string') return a.data.names;
  return '-';
}

/** Branch an alert belongs to (falls back to the officer's branch). */
export function alertBranch(a) {
  return a.branch_id || officerBranchId(a.officer_id);
}

export function unreadAlertCount() {
  let n = 0;
  for (const a of state.alerts.values()) if (!a.read_at) n += 1;
  return n;
}

export function isLoaded(name) {
  return Boolean(loaded[name]);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/**
 * Loads the signed-in user's base data: settings, branches, profiles, alerts.
 * @param {any} me
 */
export async function init(me) {
  state.me = me;
  await Promise.all([loadSettings(), loadBranches(), loadProfiles(), loadRegions(), loadRoles()]);
  state.today = localDateString(new Date(), tz());
  scheduleDayChange();
}

export async function loadSettings() {
  const data = await must(
    supabase.from('app_settings').select('*').eq('id', true).maybeSingle(),
    'Loading settings',
  );
  const before = tz();
  state.settings = { ...DEFAULT_SETTINGS, ...(data || {}) };
  if (state.today && before !== tz()) refreshToday();
  emit('settings');
}

/** Replaces settings after a save. */
export function setSettings(row) {
  const before = tz();
  state.settings = { ...DEFAULT_SETTINGS, ...row };
  if (before !== tz()) refreshToday();
  emit('settings');
}

export async function loadBranches() {
  const rows = await fetchAll(() => supabase.from('branches').select('*').order('name').order('id'), 'Loading branches');
  state.branches = new Map(rows.map((r) => [r.id, r]));
  emit('branches');
}

export async function loadProfiles() {
  const rows = await fetchAll(() => supabase.from('profiles').select('*').order('full_name').order('id'), 'Loading team');
  state.profiles = new Map(rows.map((r) => [r.id, r]));
  if (state.me && state.profiles.has(state.me.id)) state.me = state.profiles.get(state.me.id);
  emit('profiles');
}

export async function loadRegions() {
  const rows = await fetchAll(() => supabase.from('regions').select('*').order('name').order('id'), 'Loading regions');
  state.regions = new Map(rows.map((r) => [r.id, r]));
  emit('regions');
}

export async function loadRoles() {
  const rows = await fetchAll(() => supabase.from('roles').select('*').order('name').order('id'), 'Loading roles');
  state.roles = new Map(rows.map((r) => [r.id, r]));
  emit('roles');
}

export function upsertRegion(row) {
  state.regions.set(row.id, row);
  emit('regions');
}

export function removeRegion(id) {
  state.regions.delete(id);
  // Branches that pointed at it lose the link in the database (on delete set null).
  for (const [k, b] of state.branches) if (b.region_id === id) state.branches.set(k, { ...b, region_id: null });
  emit('regions');
  emit('branches');
}

/** Fencing master: loaded once, then kept current by the screens that edit it. */
let fencesLoading = null;
export function ensureFences() {
  if (!fencesLoading) {
    fencesLoading = loadFences().catch((err) => {
      fencesLoading = null;
      throw err;
    });
  }
  return fencesLoading;
}

export async function loadFences() {
  const rows = await fetchAll(() => supabase.from('fences').select('*').order('scope').order('id'), 'Loading fences');
  state.fences = new Map(rows.map((r) => [r.id, r]));
  emit('fences');
}

export function upsertFence(row) {
  state.fences.set(row.id, row);
  emit('fences');
}

export function removeFence(id) {
  state.fences.delete(id);
  emit('fences');
}

export function upsertRole(row) {
  state.roles.set(row.id, row);
  emit('roles');
}

export function removeRole(id) {
  state.roles.delete(id);
  emit('roles');
}

/** Puts one changed row back into the cache (tables without realtime). */
export function upsertProfile(row) {
  state.profiles.set(row.id, row);
  emit('profiles');
}

export function upsertBranch(row) {
  state.branches.set(row.id, row);
  emit('branches');
}

/** Live positions, today's duty sessions and today's tasks. */
export function ensureLive() {
  if (loaded.live) return Promise.resolve();
  if (!loading.live) {
    loading.live = loadLive().finally(() => { loading.live = null; });
  }
  return loading.live;
}

async function loadLive() {
  const day = state.today;
  const [live, sessions, tasks] = await Promise.all([
    fetchAll(() => supabase.from('officer_live').select('*').order('officer_id'), 'Loading live positions'),
    fetchAll(() => supabase.from('duty_sessions').select('*').eq('work_date', day).order('id'), 'Loading duty sessions'),
    fetchAll(() => supabase.from('tasks').select('*').eq('work_date', day).order('sequence').order('id'), 'Loading tasks'),
  ]);
  const liveMap = new Map();
  for (const row of live) {
    const prev = state.live.get(row.officer_id);
    // Keep a newer row that realtime delivered while the fetch was running.
    liveMap.set(row.officer_id, prev && prev.updated_at > row.updated_at ? prev : row);
  }
  state.live = liveMap;
  state.sessions = new Map(sessions.map((s) => [s.officer_id, s]));
  state.tasks = new Map(tasks.map((t) => [t.id, t]));
  loaded.live = true;
  emit('officer_live', { eventType: 'LOAD' });
  emit('duty_sessions', { eventType: 'LOAD' });
  emit('tasks', { eventType: 'LOAD' });
}

export function ensureCustomers() {
  if (loaded.customers) return Promise.resolve();
  if (!loading.customers) {
    loading.customers = loadCustomers().finally(() => { loading.customers = null; });
  }
  return loading.customers;
}

async function loadCustomers() {
  const rows = await fetchAll(
    () => supabase.from('customers').select('*').order('created_at', { ascending: false }).order('id'),
    'Loading customers',
  );
  state.customers = new Map(rows.map((r) => [r.id, r]));
  loaded.customers = true;
  emit('customers', { eventType: 'LOAD' });
}

export function ensureAlerts() {
  if (loaded.alerts) return Promise.resolve();
  if (!loading.alerts) {
    loading.alerts = loadAlerts().finally(() => { loading.alerts = null; });
  }
  return loading.alerts;
}

async function loadAlerts() {
  // Every unread alert (for the counters) plus the latest 300 of any state.
  const [unread, recent] = await Promise.all([
    fetchAll(
      () => supabase.from('alerts').select('*').is('read_at', null).order('created_at', { ascending: false }).order('id'),
      'Loading alerts',
    ),
    must(
      supabase.from('alerts').select('*').order('created_at', { ascending: false }).limit(300),
      'Loading alerts',
    ),
  ]);
  const map = new Map();
  for (const a of [...recent, ...unread]) map.set(a.id, a);
  state.alerts = map;
  loaded.alerts = true;
  emit('alerts', { eventType: 'LOAD' });
}

/** Marks alerts read locally (realtime confirms shortly after). */
export function markAlertsReadLocal(ids, at) {
  for (const id of ids) {
    const a = state.alerts.get(id);
    if (a) state.alerts.set(id, { ...a, read_at: at });
  }
  emit('alerts', { eventType: 'UPDATE' });
}

/** Puts a written row into the cache right away (realtime will confirm). */
export function applyLocal(table, eventType, row, old) {
  handleChange(table, { eventType, new: row || {}, old: old || {} });
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------

let channel = null;
let hadDrop = false;
let closing = false;

function setConn(value) {
  if (state.conn === value) return;
  state.conn = value;
  emit('conn', value);
}

function handleChange(table, payload) {
  const type = payload.eventType;
  const row = payload.new || {};
  const old = payload.old || {};
  switch (table) {
    case 'officer_live': {
      if (type === 'DELETE') state.live.delete(old.officer_id);
      else state.live.set(row.officer_id, row);
      break;
    }
    case 'duty_sessions': {
      if (type === 'DELETE') {
        for (const [k, s] of state.sessions) if (s.id === old.id) state.sessions.delete(k);
      } else if (row.work_date === state.today) {
        state.sessions.set(row.officer_id, row);
      }
      break;
    }
    case 'tasks': {
      if (type === 'DELETE') state.tasks.delete(old.id);
      else if (row.work_date === state.today) state.tasks.set(row.id, row);
      else state.tasks.delete(row.id);
      break;
    }
    case 'customers': {
      if (!loaded.customers) break;
      if (type === 'DELETE') state.customers.delete(old.id);
      else state.customers.set(row.id, row);
      break;
    }
    case 'alerts': {
      if (type === 'DELETE') state.alerts.delete(old.id);
      else {
        const isNew = type === 'INSERT' && !state.alerts.has(row.id);
        state.alerts.set(row.id, row);
        if (isNew) emit('alert-new', row);
      }
      break;
    }
    default:
      break;
  }
  emit(table, { eventType: type, row, old });
}

/** Opens the single realtime channel. */
export function connect() {
  if (channel) return;
  closing = false;
  setConn('connecting');
  let ch = supabase.channel('trackit-db');
  for (const table of REALTIME_TABLES) {
    ch = ch.on('postgres_changes', { event: '*', schema: 'public', table }, (payload) => handleChange(table, payload));
  }
  channel = ch.subscribe((status, err) => {
    if (status === 'SUBSCRIBED') {
      setConn('on');
      if (hadDrop) {
        hadDrop = false;
        resync();
      }
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      if (closing) return;
      if (err) console.warn('Realtime:', status, err.message || err);
      hadDrop = true;
      setConn('off');
    }
  });
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', onOnline);
}

function onOffline() {
  hadDrop = true;
  setConn('off');
}

function onOnline() {
  setConn('connecting');
}

/** Closes the channel and timers (sign out). */
export async function disconnect() {
  closing = true;
  clearTimeout(dayTimer);
  clearInterval(tickTimer);
  window.removeEventListener('offline', onOffline);
  window.removeEventListener('online', onOnline);
  if (channel) {
    const ch = channel;
    channel = null;
    try {
      await supabase.removeChannel(ch);
    } catch (err) {
      console.warn('Realtime close failed', err);
    }
  }
}

/** After a dropped connection: refetch what is loaded, once. */
async function resync() {
  const jobs = [loadSettings(), loadBranches(), loadProfiles()];
  if (loaded.live) jobs.push(loadLive());
  if (loaded.customers) jobs.push(loadCustomers());
  if (loaded.alerts) jobs.push(loadAlerts());
  const results = await Promise.allSettled(jobs);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) console.warn('Resync incomplete', failed.reason);
  emit('resync');
}

// ---------------------------------------------------------------------------
// Clock: local day changes and "last seen" relabelling (memory only)
// ---------------------------------------------------------------------------

let dayTimer = 0;
let tickTimer = 0;

function refreshToday() {
  const now = localDateString(new Date(), tz());
  if (now === state.today) return;
  state.today = now;
  if (loaded.live) {
    loaded.live = false;
    ensureLive().catch((err) => console.error(err));
  }
  emit('day', now);
}

function scheduleDayChange() {
  clearTimeout(dayTimer);
  dayTimer = setTimeout(() => {
    refreshToday();
    scheduleDayChange();
  }, msUntilNextLocalDay(tz()) + 2000);
}

/** Starts the 30-second re-render tick. It never touches the database. */
export function startTicker() {
  clearInterval(tickTimer);
  tickTimer = setInterval(() => emit('tick'), 30000);
}
