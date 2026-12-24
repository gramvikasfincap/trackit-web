// CSV builder (RFC 4180 quoting). Pure: no DOM.

export const UTF8_BOM = '\uFEFF';

/**
 * One CSV cell. Text that a spreadsheet would run as a formula is prefixed
 * with an apostrophe so exported names cannot execute.
 * @param {unknown} value
 */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Builds CSV text with CRLF line endings.
 * @param {string[]} headers
 * @param {unknown[][]} rows
 * @param {{bom?: boolean}} [opts] bom: prepend a UTF-8 BOM so Excel detects UTF-8
 */
export function toCsv(headers, rows, opts = {}) {
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  const body = `${lines.join('\r\n')}\r\n`;
  return opts.bom ? UTF8_BOM + body : body;
}
