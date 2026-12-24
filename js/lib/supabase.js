// Supabase client (supabase-js v2 UMD loaded from the CDN as window.supabase).

import { supabaseUrl, supabaseKey } from '../config.js';
import { AppError, errorMessage } from './errors.js';

/** False while config.js still holds the placeholders. */
export function isConfigured() {
  return typeof supabaseUrl === 'string'
    && /^https:\/\/[^\s/]+/.test(supabaseUrl)
    && !supabaseUrl.includes('YOUR_')
    && typeof supabaseKey === 'string'
    && supabaseKey.length > 20
    && !supabaseKey.includes('YOUR_');
}

/** @type {any} */
export const supabase = isConfigured() && globalThis.supabase && globalThis.supabase.createClient
  ? globalThis.supabase.createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
  })
  : null;

/**
 * Awaits a query builder and returns its data, or throws an AppError with a
 * readable message.
 * @param {PromiseLike<{data: any, error: any}>} query
 * @param {string} what short description for the message, e.g. "Loading tasks"
 */
export async function must(query, what) {
  const { data, error } = await query;
  if (error) throw new AppError(`${what}: ${errorMessage(error)}`, error);
  return data;
}

/**
 * Fetches every row by paging with .range(); PostgREST returns at most 1000
 * rows per request. makeQuery must return a fresh, ordered query each call.
 * @param {() => any} makeQuery
 * @param {string} what
 * @param {number} [pageSize]
 */
export async function fetchAll(makeQuery, what, pageSize = 1000) {
  const out = [];
  for (let from = 0; from < 500000; from += pageSize) {
    const data = await must(makeQuery().range(from, from + pageSize - 1), what);
    out.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return out;
}
