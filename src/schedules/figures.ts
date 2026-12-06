import { parseDocument } from 'htmlparser2';
import { isTag, type ChildNode, type Element } from 'domhandler';
import {
  aggregate,
  currencyCodes,
  formatValue,
  isAggregate,
  parseFormatSpec,
  rowFilter,
  toNumber,
  type Aggregate,
} from '../shared/template.js';
import type { DashboardDoc } from '../dashboards/validate.js';

/**
 * The key figures of a dashboard, worked out on the server as the page works
 * them out in the browser: each figure (pt-kpi) and figure with its trend
 * (pt-sparkline) of the tab that opens first, with its number formatted and
 * its change. An email shows them; charts and tables stay on the page.
 */

export type SourceData = { columns: { name: string }[]; rows: unknown[][]; truncated?: boolean } | { error: string };

export interface Figure {
  label: string;
  value: string;
  /** The change against the previous period (pt-kpi) or the first point (pt-sparkline). */
  change: { text: string; tone: 'good' | 'bad' | 'flat'; against: 'previous' | 'first' } | null;
  /** Its data could not be read. */
  failed: boolean;
  /** It adds up amounts in several currencies: no number is shown, as on the page. */
  mixed?: boolean;
}

/** At most this many figures go in an email. */
export const MAX_FIGURES = 12;

const FIGURE_TAGS = new Set(['pt-kpi', 'pt-sparkline']);

/** Figure elements outside repeated parts, of the first tab (or of a page without tabs), or of every tab. */
export function figureElements(doc: DashboardDoc, everyTab = false): Element[] {
  const firstTab = everyTab ? undefined : doc.tabs?.[0]?.id;
  const out: Element[] = [];
  const walk = (nodes: ChildNode[], tab: string | undefined) => {
    for (const node of nodes) {
      if (!isTag(node)) continue;
      // A repeated element's figures read a loop variable: not one figure each.
      if (node.attribs['data-each'] !== undefined) continue;
      const own = node.attribs['data-tab'] ?? tab;
      if (own !== undefined && firstTab !== undefined && own !== firstTab) continue;
      if (FIGURE_TAGS.has(node.name)) out.push(node);
      else walk(node.children, own);
    }
  };
  walk(parseDocument(doc.html, { lowerCaseTags: true, lowerCaseAttributeNames: true }).children, undefined);
  return out;
}

/** A label as written, without bindings the email cannot fill. */
export const plain = (text: string | undefined) => (text ?? '').replace(/\{\{[^{}]*\}\}/g, '').replace(/\s+/g, ' ').trim();

export function objects(source: { columns: { name: string }[]; rows: unknown[][] }): Record<string, unknown>[] {
  return source.rows.map((r) => Object.fromEntries(source.columns.map((c, i) => [c.name, r[i]])));
}

/** A value in a figure's format; null when the rows it covers hold several currencies. */
export function formatted(value: unknown, spec: string | undefined, covered: Record<string, unknown>[], locale: string, currency: string): string | null {
  const parsed = spec ? parseFormatSpec(spec) : null;
  if (!parsed) return formatValue(value, undefined, locale, currency);
  let code = currency;
  if (parsed.currency && 'code' in parsed.currency) code = parsed.currency.code;
  else if (parsed.currency) {
    const codes = currencyCodes(covered, parsed.currency.path[parsed.currency.path.length - 1]!);
    if (codes.length > 1) return null;
    code = codes[0] ?? currency;
  }
  return formatValue(value, parsed.format, locale, code);
}

function change(current: unknown, previous: unknown, better: string | undefined, locale: string, against: 'previous' | 'first'): Figure['change'] {
  const cur = toNumber(current);
  const prev = toNumber(previous);
  if (cur === null || prev === null || prev === 0) return null;
  const c = (cur - prev) / Math.abs(prev);
  let tone: 'good' | 'bad' | 'flat' = 'flat';
  // Changes under 5 % stay grey, as on the page.
  if ((better === 'up' || better === 'down') && Math.abs(c) >= 0.05) tone = c > 0 === (better === 'up') ? 'good' : 'bad';
  const arrow = c > 0 ? '▲ ' : c < 0 ? '▼ ' : '';
  return { text: arrow + formatValue(Math.abs(c), 'ratio', locale), tone, against };
}

const aggOf = (value: string | undefined, fallback: Aggregate): Aggregate => (value && isAggregate(value) ? value : fallback);

/** Rows in the order of x: dates and numbers sorted, text as it came. */
export function inOrder(rows: Record<string, unknown>[], x: string): Record<string, unknown>[] {
  const values = rows.map((r) => r[x]);
  if (values.every((v) => toNumber(v) !== null)) return [...rows].sort((a, b) => toNumber(a[x])! - toNumber(b[x])!);
  if (values.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v))) return [...rows].sort((a, b) => String(a[x]).localeCompare(String(b[x])));
  return rows;
}

export function figuresOf(doc: DashboardDoc, data: Record<string, SourceData>, region: { locale: string; currency: string }): Figure[] {
  const currency = doc.currency ?? region.currency;
  const { locale } = region;
  const out: Figure[] = [];
  for (const el of figureElements(doc).slice(0, MAX_FIGURES)) {
    const a = el.attribs;
    const label = plain(a['label']);
    const source = a['data'] && Object.hasOwn(data, a['data']) ? data[a['data']] : undefined;
    if (!source || 'error' in source) {
      out.push({ label, value: '–', change: null, failed: true });
      continue;
    }
    let rows = objects(source);
    // where="is_total == 0": the figure reads only the rows that match, as on the page.
    if (a['where']) rows = rows.filter(rowFilter(a['where']));
    if (el.name === 'pt-sparkline') {
      rows = a['x'] ? inOrder(rows, a['x']) : rows;
      const ys = rows.map((r) => r[a['y'] ?? '']);
      const agg = aggOf(a['aggregate'], 'last');
      const value = aggregate(ys, agg);
      const numbers = ys.map(toNumber).filter((n): n is number => n !== null);
      const text = formatted(value, a['format'], rows, locale, currency);
      out.push({
        label,
        value: text ?? '',
        change: text !== null && numbers.length > 1 ? change(numbers[numbers.length - 1], numbers[0], a['better'], locale, 'first') : null,
        failed: false,
        ...(text === null ? { mixed: true } : {}),
      });
      continue;
    }
    const column = a['value'] ?? '';
    const agg = aggOf(a['aggregate'], 'first');
    const value = aggregate(
      rows.map((r) => r[column]),
      agg,
    );
    const covered = agg === 'first' ? rows.slice(0, 1) : agg === 'last' ? rows.slice(-1) : rows;
    const text = formatted(value, a['format'], covered, locale, currency);
    let delta: Figure['change'] = null;
    const compareFormat = a['compare-format'] ?? a['format'];
    const mixed = text === null || formatted(0, compareFormat, covered, locale, currency) === null;
    if (a['compare'] && !mixed) {
      const previous = aggregate(
        rows.map((r) => r[a['compare']!]),
        agg,
      );
      const current = a['compare-value']
        ? aggregate(
            rows.map((r) => r[a['compare-value']!]),
            agg,
          )
        : value;
      delta = change(current, previous, a['better'], locale, 'previous');
    }
    out.push({ label, value: text ?? '', change: delta, failed: false, ...(text === null ? { mixed: true } : {}) });
  }
  return out;
}
