// Readable error messages for toasts. Pure.

export class AppError extends Error {
  /**
   * @param {string} message text safe to show to the user
   * @param {unknown} [cause]
   */
  constructor(message, cause) {
    super(message);
    this.name = 'AppError';
    this.cause = cause;
  }
}

/**
 * Turns a Supabase / fetch / JS error into one sentence for the user.
 * @param {unknown} err
 */
export function errorMessage(err) {
  if (!err) return 'Something went wrong.';
  if (typeof err === 'string') return err;
  const e = /** @type {{name?: string, code?: string, message?: string, details?: string}} */ (err);
  const msg = String(e.message || '');
  if (e.name === 'AppError') return msg;
  if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(msg)) {
    return 'Network problem. Check the internet connection and try again.';
  }
  if (/JWT expired|invalid JWT|refresh token/i.test(msg)) return 'Your session has expired. Please sign in again.';
  switch (e.code) {
    case '42501':
      return 'You do not have permission to do this.';
    case '23505':
      return 'That value is already in use (for example the employee code). Use a different one.';
    case '23514':
      return 'One of the values is outside the allowed range.';
    case '23503':
      return 'This record is linked to something that is missing or still in use.';
    case '23502':
      return 'A required value is missing.';
    case 'PGRST116':
      return 'The record was not found. It may have been deleted.';
    case 'PGRST301':
      return 'Your session has expired. Please sign in again.';
    default:
      break;
  }
  if (/row-level security|permission denied/i.test(msg)) return 'You do not have permission to do this.';
  return msg || 'Something went wrong.';
}
