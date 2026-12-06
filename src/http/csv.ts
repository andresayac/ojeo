/** CSV files that spreadsheets open right in each locale. */

export function usesDecimalComma(locale: string): boolean {
  try {
    return new Intl.NumberFormat(locale).format(1.5).includes(',');
  } catch {
    return false;
  }
}

/**
 * Comma separator and dot decimals, or semicolon and comma decimals where the
 * locale writes decimals with a comma (what Excel expects there). Starts with
 * a byte order mark so Excel reads UTF-8.
 */
export function toCsv(columns: { name: string }[], rows: unknown[][], locale: string): string {
  const comma = usesDecimalComma(locale);
  const sep = comma ? ';' : ',';
  const quote = (s: string) => (/["\r\n]/.test(s) || s.includes(sep) ? `"${s.replace(/"/g, '""')}"` : s);
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return Number.isFinite(v) ? (comma ? String(v).replace('.', ',') : String(v)) : '';
    if (typeof v === 'bigint' || typeof v === 'boolean') return String(v);
    let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Text that starts like a formula is kept as text, so the spreadsheet never runs it.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return quote(s);
  };
  // Headers come from query aliases and page settings: they get the same formula guard as cells.
  const lines = [columns.map((c) => cell(c.name)).join(sep), ...rows.map((r) => r.map(cell).join(sep))];
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** A safe file name: letters, digits, dots, hyphens and underscores. */
export function csvFileName(...parts: string[]): string {
  return dataFileName('csv', ...parts);
}

/** A safe file name with an extension: csv, or a plugin format's (xlsx). */
export function dataFileName(extension: string, ...parts: string[]): string {
  const base = parts
    .map((p) => p.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean)
    .join('-');
  return `${base.slice(0, 120) || 'data'}.${extension.replace(/[^a-z0-9]/g, '') || 'dat'}`;
}
