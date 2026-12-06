import type { DashboardDoc } from '../dashboards/validate.js';
import { UserError } from '../errors.js';
import { AGGREGATES, aggregate, formatValue, isAggregate, parseCondition as parseRowCondition, parseFormatSpec, rowFilter, toNumber, type Aggregate } from '../shared/template.js';
import { figureElements, formatted, inOrder, objects, plain, type SourceData } from './figures.js';

/**
 * Alerts: a scheduled delivery that goes out only when a condition on the
 * dashboard's data changes. The condition is about figures worked out as the
 * page works them out (a data source, a column, an aggregate): one figure
 * against a threshold ("sales today below 100"), or two figures that should
 * match, a reconciliation check ("orders in the shop and in billing differ by
 * more than 1 %"). At each check the figures are read fresh, as whoever set
 * the alert. The email goes when the condition starts to hold; if chosen,
 * again at every check while it holds, and once when it stops.
 */

export const OPERATORS = ['above', 'at_least', 'below', 'at_most', 'equals', 'not_equals'] as const;
export type Operator = (typeof OPERATORS)[number];
export const TOLERANCE_UNITS = ['percent', 'absolute'] as const;

/** A figure of the dashboard's data: an aggregate of a column of one of its sources. */
export interface FigureRef {
  source: string;
  /** Null to count the rows. */
  column: string | null;
  aggregate: Aggregate;
  /** The name people see: the page's label for one of its key figures. */
  label: string | null;
  /** The figure's format on the page, such as money:EUR. */
  format: string | null;
  /** Rows go in the order of this column first (a trend's x), so first and last are the earliest and latest. */
  order: string | null;
  /** Only the rows that match, as the page's figure reads them (where="is_total == 0"); left out by alerts saved before it existed. */
  where?: string | null;
}

interface Notify {
  /** Sent again at every check while it holds, not only when it starts to. */
  repeat: boolean;
  /** Sent once more when it stops holding. */
  recovery: boolean;
}

export type AlertCondition =
  | (Notify & { kind: 'threshold'; figure: FigureRef; op: Operator; value: number })
  /** A reconciliation check: it holds when the two figures differ by more than the tolerance. */
  | (Notify & { kind: 'match'; figure: FigureRef; other: FigureRef; tolerance: number; unit: 'percent' | 'absolute' });

/** Why a figure has no value: its data could not be read, a column it names is not there, or nothing to work it out from. */
export type FigureProblem = 'source_failed' | 'no_column' | 'no_value';

export interface FigureValue {
  label: string | null;
  value: number | null;
  /** As the page shows it. */
  text: string;
  problem: FigureProblem | null;
  /** The column that is not there, for no_column. */
  missing?: string;
}

/** A condition checked against the data. */
export interface Check {
  /** One for a threshold, two for a match. */
  values: FigureValue[];
  /** Null when a figure could not be worked out. */
  holds: boolean | null;
  /** For a match: how far apart the figures are, in the first one's format, and as a share of the second. */
  difference: { text: string; percent: string | null } | null;
  /** The threshold, or the difference a match allows, as the figure shows it. */
  limit: string;
}

/** Formats that are not about quantities: a figure with one is shown as a plain number. */
const NOT_QUANTITIES = new Set(['date', 'datetime', 'month', 'text']);

const bad = (message: string) => new UserError(message, 'invalid', 'schedule.bad_condition');

/** An optional short text: absent, null and blank are null. */
function text(v: unknown, max: number, name: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) throw bad(`${name} must be a text of at most ${max} characters.`);
  return v.trim() || null;
}

function parseFigure(doc: DashboardDoc, input: unknown, name: string): FigureRef {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad(`${name} must be an object with source, column and aggregate.`);
  const f = input as Record<string, unknown>;
  const source = f['source'];
  if (typeof source !== 'string' || !Object.hasOwn(doc.data ?? {}, source)) {
    throw new UserError(`This dashboard has no data source "${String(source)}".`, 'invalid', 'dashboard.no_source', { p1: String(source) });
  }
  const agg = f['aggregate'];
  if (typeof agg !== 'string' || !isAggregate(agg)) throw bad(`${name}.aggregate must be one of: ${AGGREGATES.join(', ')}.`);
  const column = text(f['column'], 128, `${name}.column`);
  if (!column && agg !== 'count') throw bad(`${name}.column is needed to work out ${agg}; only count works without one, counting rows.`);
  const format = text(f['format'], 40, `${name}.format`);
  if (format && !parseFormatSpec(format)) throw bad(`${name}.format "${format}" is not a format.`);
  const where = text(f['where'], 200, `${name}.where`);
  if (where && !parseRowCondition(where)) throw bad(`${name}.where "${where}" is not a condition.`);
  return {
    source,
    column,
    aggregate: agg,
    label: text(f['label'], 80, `${name}.label`),
    format,
    order: text(f['order'], 128, `${name}.order`),
    ...(where ? { where } : {}),
  };
}

const flag = (v: unknown, fallback: boolean, name: string): boolean => {
  if (v === undefined) return fallback;
  if (typeof v !== 'boolean') throw bad(`${name} must be true or false.`);
  return v;
};

/** Reads an alert's condition from a request; null for a plain delivery. */
export function parseCondition(doc: DashboardDoc, input: unknown): AlertCondition | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw bad('condition must be null or an object whose kind is threshold or match.');
  const c = input as Record<string, unknown>;
  const notify = { repeat: flag(c['repeat'], false, 'repeat'), recovery: flag(c['recovery'], true, 'recovery') };
  if (c['kind'] === 'threshold') {
    const op = c['op'];
    if (typeof op !== 'string' || !(OPERATORS as readonly string[]).includes(op)) throw bad(`op must be one of: ${OPERATORS.join(', ')}.`);
    const value = c['value'];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new UserError('The threshold must be a number.', 'invalid', 'schedule.bad_threshold');
    return { kind: 'threshold', figure: parseFigure(doc, c['figure'], 'figure'), op: op as Operator, value, ...notify };
  }
  if (c['kind'] === 'match') {
    const tolerance = c['tolerance'] ?? 0;
    if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
      throw new UserError('The difference allowed must be a number, 0 or more.', 'invalid', 'schedule.bad_tolerance');
    }
    const unit = c['unit'] ?? 'absolute';
    if (unit !== 'percent' && unit !== 'absolute') throw bad(`unit must be one of: ${TOLERANCE_UNITS.join(', ')}.`);
    return { kind: 'match', figure: parseFigure(doc, c['figure'], 'figure'), other: parseFigure(doc, c['other'], 'other'), tolerance, unit, ...notify };
  }
  throw bad('condition.kind must be threshold or match.');
}

/** The figures a condition reads. */
export const figuresIn = (c: AlertCondition): FigureRef[] => (c.kind === 'match' ? [c.figure, c.other] : [c.figure]);

/** The data sources a condition reads. */
export const conditionSources = (c: AlertCondition): string[] => [...new Set(figuresIn(c).map((f) => f.source))];

/**
 * The page's key figures (pt-kpi, pt-sparkline) of every tab, as figures an
 * alert can watch: the same source, column, aggregate and format.
 */
export function pageFigures(doc: DashboardDoc): FigureRef[] {
  const out: FigureRef[] = [];
  const seen = new Set<string>();
  for (const el of figureElements(doc, true)) {
    const a = el.attribs;
    const source = a['data'];
    if (!source || !Object.hasOwn(doc.data ?? {}, source)) continue;
    const trend = el.name === 'pt-sparkline';
    const column = (trend ? a['y'] : a['value'])?.trim();
    if (!column) continue;
    const given = a['aggregate'];
    const ref: FigureRef = {
      source,
      column,
      aggregate: given && isAggregate(given) ? given : trend ? 'last' : 'first',
      label: plain(a['label']) || null,
      format: a['format'] && parseFormatSpec(a['format']) ? a['format'] : null,
      order: trend ? a['x']?.trim() || null : null,
      ...(a['where']?.trim() ? { where: a['where'].trim() } : {}),
    };
    const key = JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

/** A number as a figure shows it; a plain number where its format is not a quantity or mixes currencies. */
function show(value: number, ref: FigureRef, covered: Record<string, unknown>[], locale: string, currency: string): string {
  const spec = ref.format && !NOT_QUANTITIES.has(ref.format) ? ref.format : undefined;
  return formatted(value, spec, covered, locale, currency) ?? formatValue(value, undefined, locale);
}

interface Worked extends FigureValue {
  covered: Record<string, unknown>[];
}

function work(ref: FigureRef, data: Record<string, SourceData>, locale: string, currency: string): Worked {
  const source = Object.hasOwn(data, ref.source) ? data[ref.source] : undefined;
  const none = { label: ref.label, value: null, text: '', covered: [] };
  if (!source || 'error' in source) return { ...none, problem: 'source_failed' };
  for (const c of [ref.column, ref.order]) {
    if (c && !source.columns.some((x) => x.name === c)) return { ...none, problem: 'no_column', missing: c };
  }
  let rows = objects(source);
  if (ref.where) rows = rows.filter(rowFilter(ref.where));
  if (ref.order) rows = inOrder(rows, ref.order);
  const raw = aggregate(
    rows.map((r) => (ref.column ? r[ref.column] : 1)),
    ref.aggregate,
  );
  // Adding up no rows is 0, as counting them is.
  const value = ref.aggregate === 'sum' && raw === null ? 0 : toNumber(raw);
  if (value === null) return { ...none, problem: 'no_value' };
  const covered = ref.aggregate === 'first' ? rows.slice(0, 1) : ref.aggregate === 'last' ? rows.slice(-1) : rows;
  return { label: ref.label, value, text: show(value, ref, covered, locale, currency), problem: null, covered };
}

/** Equal but for the last digits a sum of decimals leaves. */
const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

export function compare(a: number, op: Operator, b: number): boolean {
  switch (op) {
    case 'above':
      return a > b && !same(a, b);
    case 'at_least':
      return a > b || same(a, b);
    case 'below':
      return a < b && !same(a, b);
    case 'at_most':
      return a < b || same(a, b);
    case 'equals':
      return same(a, b);
    case 'not_equals':
      return !same(a, b);
  }
}

const strip = ({ covered: _covered, ...v }: Worked): FigureValue => v;

/** Checks a condition against a dashboard's data, in the dashboard's locale and currency. */
export function checkCondition(c: AlertCondition, data: Record<string, SourceData>, region: { locale: string; currency: string }): Check {
  const { locale, currency } = region;
  const a = work(c.figure, data, locale, currency);
  if (c.kind === 'threshold') {
    return {
      values: [strip(a)],
      holds: a.value === null ? null : compare(a.value, c.op, c.value),
      difference: null,
      limit: show(c.value, c.figure, a.covered, locale, currency),
    };
  }
  const b = work(c.other, data, locale, currency);
  const limit = c.unit === 'percent' ? formatValue(c.tolerance / 100, 'ratio', locale) : show(c.tolerance, c.figure, a.covered, locale, currency);
  if (a.value === null || b.value === null) return { values: [strip(a), strip(b)], holds: null, difference: null, limit };
  const gap = Math.abs(a.value - b.value);
  // As a share of the second figure, the one checked against; of nothing, any gap is all of it.
  const share = b.value === 0 ? (gap === 0 ? 0 : null) : gap / Math.abs(b.value);
  const over = (x: number, allowed: number) => x > allowed && !same(x, allowed);
  const holds = c.unit === 'percent' ? share === null || over(share * 100, c.tolerance) : over(gap, c.tolerance);
  return {
    values: [strip(a), strip(b)],
    holds,
    difference: { text: show(gap, c.figure, a.covered, locale, currency), percent: share === null ? null : formatValue(share, 'ratio', locale) },
    limit,
  };
}

/** What a check means for an alert: an email that it holds, one that it stopped holding, or none. */
export function alertEvent(c: AlertCondition, before: 'ok' | 'firing' | null, holds: boolean): 'firing' | 'resolved' | null {
  if (holds) return before !== 'firing' || c.repeat ? 'firing' : null;
  return before === 'firing' && c.recovery ? 'resolved' : null;
}
