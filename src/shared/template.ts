/**
 * The dashboard template language, shared by the server (validation) and the
 * isolated frame (rendering). Keep this file free of Node and DOM APIs.
 *
 *   Blocks      <section data-block="Sales" data-width="half">…</section>
 *   Bindings    {{sales.total}}  {{sales.total|sum|num}}  {{r.campaign}}  {{filters.period.from|date}}
 *   Loops       <tr data-each="r in sales">…</tr>
 *   Rules       data-if="r.sales > 200"   data-when="r.rate < 7" data-when-style="color: var(--bad)"
 *   Components  <pt-bar-chart data="sales" x="campaign" y="total"></pt-bar-chart>
 */

export const WIDTHS = { full: 12, 'two-thirds': 8, half: 6, third: 4, quarter: 3 } as const;
export type Width = keyof typeof WIDTHS;

export const FORMATS = ['num', 'int', 'dec1', 'dec2', 'pct', 'ratio', 'money', 'money0', 'eur', 'eur0', 'usd', 'compact', 'date', 'datetime', 'month', 'text'] as const;
export type Format = (typeof FORMATS)[number];

export const FORMAT_HELP: Record<Format, string> = {
  num: 'number with grouping, up to 2 decimals',
  int: 'whole number',
  dec1: 'one decimal',
  dec2: 'two decimals',
  pct: 'value that already is a percentage (8.4 → 8.4 %)',
  ratio: 'fraction shown as a percentage (0.084 → 8.4 %)',
  money: "money in the page's currency (the team's, unless the page sets \"currency\"), with that currency's usual decimals; money:EUR fixes the currency, money:r.currency reads it from a column",
  money0: "money in the page's currency, whole units",
  eur: 'euros with cents',
  eur0: 'whole euros, no cents',
  usd: 'US dollars',
  compact: 'short form (12.3K)',
  date: 'date from YYYY-MM-DD',
  datetime: 'date and time from YYYY-MM-DD HH:MM:SS',
  month: 'month and year',
  text: 'as is',
};

export const AGGREGATES = ['sum', 'avg', 'min', 'max', 'count', 'first', 'last'] as const;
export type Aggregate = (typeof AGGREGATES)[number];

export const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * {{ path | pipe | pipe }}. The expression starts and ends with a character
 * that is not a space, so the spaces around it belong to exactly one part of
 * the pattern: matching stays linear however many spaces follow "{{".
 */
export const BINDING = /\{\{\s*([^{}|\s](?:[^{}|]*[^{}|\s])?)\s*((?:\|\s*[A-Za-z0-9_]+(?::[A-Za-z0-9_.]+)?\s*)*)\}\}/g;

export interface Binding {
  /** The reference shown; empty for a calculation (expr). */
  path: string[];
  aggregate?: Aggregate;
  format?: Format;
  /** For money and money0: where the currency comes from, when not the page's. */
  currency?: CurrencyRef;
  /** A calculation over figures: {{t.revenue / t.spend|dec2}}, {{sum(s.spend) / sum(s.sales)|money0}}. */
  expr?: Expr;
}

/**
 * A calculation in a binding: numbers and references (source.column, a loop's
 * r.column, or an aggregate of a source's column such as sum(sales.revenue))
 * joined by + - * / with parentheses. It is worked out with numbers only, no
 * code: a missing value, or a division by zero, leaves the figure empty.
 */
export type Expr =
  | { kind: 'number'; value: number }
  | { kind: 'ref'; path: string[]; aggregate?: Aggregate }
  | { kind: 'neg'; value: Expr }
  | { kind: 'op'; op: '+' | '-' | '*' | '/'; left: Expr; right: Expr };

/** Longest calculation, and most references in one: a figure, not a program. */
const MAX_EXPRESSION = 300;
const MAX_REFS = 12;

/** Reads a calculation, or says what is wrong with it. */
export function parseExpression(text: string): Expr | string {
  if (text.length > MAX_EXPRESSION) return `The calculation {{${text.slice(0, 40)}…}} is too long: keep it under ${MAX_EXPRESSION} characters.`;
  const tokens = text.match(/\s+|\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*|[-+*/()]|./g) ?? [];
  const list = tokens.filter((t) => !/^\s+$/.test(t));
  let at = 0;
  let refs = 0;
  const fail = (why: string) => {
    throw new Error(why);
  };
  const peek = () => list[at];
  const take = () => list[at++];
  function factor(): Expr {
    const t = take();
    if (t === undefined) return fail('it ends where a figure is missing');
    if (t === '-') return { kind: 'neg', value: factor() };
    if (t === '(') {
      const inside = sum();
      if (take() !== ')') fail('a "(" is not closed');
      return inside;
    }
    if (/^\d/.test(t)) return { kind: 'number', value: Number(t) };
    if (/^[A-Za-z_]/.test(t)) {
      const name = t.replace(/\s+/g, '');
      if (peek() === '(') {
        // An aggregate of a data source's column: sum(sales.revenue).
        if (!isAggregate(name)) fail(`"${name}(" is not an aggregate; use ${AGGREGATES.join(', ')}`);
        take();
        const ref = take() ?? '';
        if (take() !== ')') fail(`write ${name}(source.column)`);
        const path = ref.replace(/\s+/g, '').split('.');
        if (path.length !== 2 || !path.every((p) => IDENT.test(p))) fail(`write ${name}(source.column)`);
        if (++refs > MAX_REFS) fail(`it uses more than ${MAX_REFS} figures`);
        return { kind: 'ref', path, aggregate: name as Aggregate };
      }
      const path = name.split('.');
      if (path.length < 2) fail(`"${name}" is not a reference: write source.column`);
      if (++refs > MAX_REFS) fail(`it uses more than ${MAX_REFS} figures`);
      return { kind: 'ref', path };
    }
    return fail(`"${t}" cannot go there`);
  }
  function product(): Expr {
    let left = factor();
    while (peek() === '*' || peek() === '/') {
      const op = take() as '*' | '/';
      left = { kind: 'op', op, left, right: factor() };
    }
    return left;
  }
  function sum(): Expr {
    let left = product();
    while (peek() === '+' || peek() === '-') {
      const op = take() as '+' | '-';
      left = { kind: 'op', op, left, right: product() };
    }
    return left;
  }
  try {
    const expr = sum();
    if (at < list.length) fail(`"${list[at]}" cannot go there`);
    return expr;
  } catch (err) {
    return `The calculation {{${text}}} cannot be read: ${err instanceof Error ? err.message : String(err)}. Write figures joined by + - * /, e.g. {{t.revenue / t.spend|dec2}} or {{sum(s.spend) / sum(s.sales)|money0}}.`;
  }
}

/** The references a calculation reads. */
export function exprRefs(expr: Expr): { path: string[]; aggregate?: Aggregate }[] {
  switch (expr.kind) {
    case 'number':
      return [];
    case 'ref':
      return [{ path: expr.path, ...(expr.aggregate ? { aggregate: expr.aggregate } : {}) }];
    case 'neg':
      return exprRefs(expr.value);
    default:
      return [...exprRefs(expr.left), ...exprRefs(expr.right)];
  }
}

/** Works a calculation out: null when a figure is missing or not a number, or something is divided by zero. */
export function evaluate(expr: Expr, resolve: (ref: { path: string[]; aggregate?: Aggregate }) => unknown): number | null {
  switch (expr.kind) {
    case 'number':
      return expr.value;
    case 'ref':
      return toNumber(resolve(expr));
    case 'neg': {
      const v = evaluate(expr.value, resolve);
      return v === null ? null : -v;
    }
    default: {
      const a = evaluate(expr.left, resolve);
      const b = evaluate(expr.right, resolve);
      if (a === null || b === null) return null;
      const out = expr.op === '+' ? a + b : expr.op === '-' ? a - b : expr.op === '*' ? a * b : b === 0 ? null : a / b;
      return out !== null && Number.isFinite(out) ? out : null;
    }
  }
}

/** The data sources and loop variables a binding reads: the heads of its references. */
export function bindingHeads(b: Binding): string[] {
  const paths = b.expr ? exprRefs(b.expr).map((r) => r.path) : [b.path];
  return [...new Set(paths.map((p) => p[0] ?? '').filter(Boolean))];
}

/** Where a money figure takes its currency from: a fixed ISO code, or a column (of the row, or of a data source). */
export type CurrencyRef = { code: string } | { path: string[] };

export interface FormatSpec {
  format: Format;
  currency?: CurrencyRef;
}

/** Formats that show money and can carry a currency. */
export const MONEY_FORMATS: readonly Format[] = ['money', 'money0'];

/**
 * A format with an optional currency: "money" (the page's currency), "money:COP"
 * (a fixed one) or "money:r.currency" / "money:currency" (read from a column).
 */
export function parseFormatSpec(spec: string): FormatSpec | null {
  const parts = spec.split(':').map((p) => p.trim());
  const name = parts[0] ?? '';
  if (parts.length > 2 || !isFormat(name)) return null;
  if (parts.length === 1) return { format: name };
  if (!MONEY_FORMATS.includes(name)) return null;
  const arg = parts[1]!;
  // Capital letters are a currency code (columns have lower-case names): only a valid one is accepted.
  if (/^[A-Z]+$/.test(arg)) return isCurrency(arg) ? { format: name, currency: { code: arg } } : null;
  const path = arg.split('.');
  return path.length <= 2 && path.every((p) => IDENT.test(p)) ? { format: name, currency: { path } } : null;
}

/** Currency codes in some rows' column: each distinct valid code once, in order. */
export function currencyCodes(rows: Record<string, unknown>[], column: string): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const v = row[column];
    const code = typeof v === 'string' ? v.trim().toUpperCase() : '';
    if (isCurrency(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

export function isFormat(value: string): value is Format {
  return (FORMATS as readonly string[]).includes(value);
}

export function isAggregate(value: string): value is Aggregate {
  return (AGGREGATES as readonly string[]).includes(value);
}

/** Parses the inside of a binding. Returns an error message when it is not valid. */
export function parseBinding(expression: string, pipes: string): Binding | string {
  const path = expression.split('.').map((p) => p.trim());
  let binding: Binding;
  if (path.length && path.every((p) => IDENT.test(p))) binding = { path };
  else if (/[-+*/()^%]|\s/.test(expression)) {
    // A calculation: its aggregates go on each figure, its format after it.
    const expr = parseExpression(expression);
    if (typeof expr === 'string') return expr;
    binding = { path: [], expr };
  } else {
    return `"{{${expression}}}" is not a valid reference. Write source.column, e.g. {{sales.total}}; give columns plain names with AS in the dataset SQL.`;
  }
  const parts = pipes
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (isAggregate(part) && binding.expr) {
      return `In a calculation, put the aggregate on each figure that combines rows: {{sum(s.revenue) / sum(s.spend)|dec2}}, not {{${expression}|${part}}}.`;
    }
    if (isAggregate(part)) {
      if (binding.aggregate || binding.format) return `In {{${expression}|…}}, put one aggregate (${AGGREGATES.join(', ')}) before the format.`;
      binding.aggregate = part;
    } else if (isFormat(part) || part.includes(':')) {
      if (binding.format) return `In {{${expression}|…}}, use only one format.`;
      const spec = parseFormatSpec(part);
      if (!spec) {
        return `"${part}" in {{${expression}|${part}}} is not a format. Only money and money0 take a currency: money:EUR (fixed) or money:r.currency (a column with ISO codes).`;
      }
      binding.format = spec.format;
      if (spec.currency && 'path' in spec.currency && binding.expr) {
        return `A calculation's money is in one currency: the page's (money), or a fixed one such as money:EUR, not money:${spec.currency.path.join('.')}.`;
      }
      if (spec.currency) binding.currency = spec.currency;
    } else {
      return `Unknown "${part}" in {{${expression}|${part}}}. Formats: ${FORMATS.join(', ')} (money and money0 take a currency: money:EUR or money:r.currency). Aggregates: ${AGGREGATES.join(', ')}.`;
    }
  }
  return binding;
}

export const EACH = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/;

const CONDITION =
  /^\s*([A-Za-z_][\w.]*)\s*(<=|>=|==|!=|<|>)\s*(-?\d+(?:\.\d+)?|'[^']{0,60}'|[A-Za-z_][\w.]*)\s*$/;

export type Operand = { kind: 'number'; value: number } | { kind: 'string'; value: string } | { kind: 'path'; value: string[] };
export interface Condition {
  left: string[];
  op: '<' | '<=' | '>' | '>=' | '==' | '!=';
  right: Operand;
}

/** A condition is a reference, an operator and a number, a 'text' or another reference. */
export function parseCondition(text: string): Condition | null {
  const m = CONDITION.exec(text);
  if (!m) return null;
  const [, left, op, right] = m as unknown as [string, string, Condition['op'], string];
  let operand: Operand;
  if (/^-?\d/.test(right)) operand = { kind: 'number', value: Number(right) };
  else if (right.startsWith("'")) operand = { kind: 'string', value: right.slice(1, -1) };
  else operand = { kind: 'path', value: right.split('.') };
  return { left: left.split('.'), op, right: operand };
}

export function compare(a: unknown, op: Condition['op'], b: unknown): boolean {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  const numeric = a !== '' && b !== '' && Number.isFinite(Number(a)) && Number.isFinite(Number(b));
  const x = numeric ? Number(a) : String(a);
  const y = numeric ? Number(b) : String(b);
  switch (op) {
    case '<':
      return x < y;
    case '<=':
      return x <= y;
    case '>':
      return x > y;
    case '>=':
      return x >= y;
    case '==':
      return x === y;
    default:
      return x !== y;
  }
}

/**
 * Whether a row of a data source passes a component's where: a condition on
 * its columns, such as is_total == 0 or brand != ''. A condition that cannot
 * be read lets no row through (the page was checked when saved).
 */
export function rowMatches(where: string, row: Record<string, unknown>): boolean {
  return rowFilter(where)(row);
}

/** The same test, with the condition read once: for filtering many rows. */
export function rowFilter(where: string): (row: Record<string, unknown>) => boolean {
  const c = parseCondition(where);
  if (!c) return () => false;
  const value = (row: Record<string, unknown>, column: string | undefined) => (column !== undefined && Object.hasOwn(row, column) ? row[column] : undefined);
  return (row) => compare(value(row, c.left[0]), c.op, c.right.kind === 'path' ? value(row, c.right.value[0]) : c.right.value);
}

// ---- Styles -----------------------------------------------------------------

const STYLE_PROPERTY =
  /^(color|background|background-color|font-size|font-weight|font-style|font-variant-numeric|text-align|text-transform|text-decoration|letter-spacing|line-height|white-space|padding(-(top|right|bottom|left|inline|block))?|margin(-(top|right|bottom|left|inline|block))?|border(-(top|right|bottom|left))?(-(color|width|style))?|border-radius|width|max-width|min-width|height|max-height|min-height|display|gap|row-gap|column-gap|flex|flex-direction|flex-wrap|flex-grow|flex-shrink|flex-basis|align-items|align-self|justify-content|grid-template-columns|grid-column|opacity|vertical-align|overflow|overflow-x)$/;
const STYLE_VALUE = /^[\w\s#.,%()\-/+*'"]+$/;

/** Returns the problems in a style attribute. Values may contain bindings such as width: {{r.share}}%. */
export function checkStyle(style: string): string[] {
  const errors: string[] = [];
  const withoutBindings = style.replace(BINDING, '0');
  for (const decl of withoutBindings.split(';')) {
    if (!decl.trim()) continue;
    const i = decl.indexOf(':');
    if (i < 1) {
      errors.push(`"${decl.trim()}" is not a CSS declaration (property: value).`);
      continue;
    }
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!STYLE_PROPERTY.test(prop)) {
      errors.push(`The style property "${prop}" is not allowed. Use layout, spacing, color and typography properties; no positioning.`);
    } else if (!value || value.length > 120 || !STYLE_VALUE.test(value) || /url|expression|import|javascript|@/i.test(value)) {
      errors.push(`The value of "${prop}" is not allowed: "${value}". No url(), imports or special characters.`);
    }
  }
  return errors;
}

// ---- Date ranges --------------------------------------------------------------

export const DATE_PRESETS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'last_month', 'this_year', 'custom'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/** Today's date (YYYY-MM-DD) in a time zone. */
export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface DateRange {
  preset: DatePreset;
  from: string;
  to: string;
  /** The period to compare with, as the filter's "compare" says. */
  previous_from: string;
  previous_to: string;
}

/** How a date range finds the period to compare with. */
export const COMPARISONS = ['weekday', 'previous', 'month', 'year'] as const;
export type Comparison = (typeof COMPARISONS)[number];

export const COMPARISON_HELP: Record<Comparison, string> = {
  weekday: 'as many days, starting on the same weekday, whole weeks earlier, so weekends fall the same way (1-22 Nov compares with 4-25 Oct); the default',
  previous: 'the days just before, as many (1-22 Nov compares with 10-31 Oct)',
  month: 'the same days one month earlier; a whole month compares with the whole month before (1-22 Nov compares with 1-22 Oct)',
  year: 'the same days one year earlier (1-22 Nov 2026 compares with 1-22 Nov 2025)',
};

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The same day some months earlier or later; the 31st becomes the last day of a shorter month. */
function shiftMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const day = Math.min(d, daysInMonth(year, month));
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isWholeMonth(from: string, to: string): boolean {
  const [y, m] = to.split('-').map(Number) as [number, number];
  return from.endsWith('-01') && from.slice(0, 7) === to.slice(0, 7) && Number(to.slice(8)) === daysInMonth(y, m);
}

/** Fields of a date range that pages and dataset parameters can use. */
export const DATE_RANGE_FIELDS = ['from', 'to', 'previous_from', 'previous_to'] as const;

/** The period to compare a range with (see COMPARISON_HELP). */
export function previousRange(from: string, to: string, compare: Comparison = 'weekday'): { previous_from: string; previous_to: string } {
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  switch (compare) {
    case 'previous':
      return { previous_from: shift(from, -days), previous_to: shift(from, -1) };
    case 'month': {
      if (isWholeMonth(from, to)) {
        const start = shiftMonths(from, -1);
        const [y, m] = start.split('-').map(Number) as [number, number];
        return { previous_from: start, previous_to: `${start.slice(0, 7)}-${String(daysInMonth(y, m)).padStart(2, '0')}` };
      }
      return { previous_from: shiftMonths(from, -1), previous_to: shiftMonths(to, -1) };
    }
    case 'year':
      return { previous_from: shiftMonths(from, -12), previous_to: shiftMonths(to, -12) };
    default: {
      const back = Math.ceil(days / 7) * 7;
      return { previous_from: shift(from, -back), previous_to: shift(to, -back) };
    }
  }
}

/** Inclusive date range for a preset, with the period to compare it with. `custom` needs from and to. */
export function resolveDateRange(preset: DatePreset, today: string, custom?: { from?: string; to?: string }, compare: Comparison = 'weekday'): DateRange {
  const base = baseRange(preset, today, custom);
  return { ...base, ...previousRange(base.from, base.to, compare) };
}

function baseRange(preset: DatePreset, today: string, custom?: { from?: string; to?: string }): Pick<DateRange, 'preset' | 'from' | 'to'> {
  const [y, m] = today.split('-');
  const firstOfMonth = `${y}-${m}-01`;
  switch (preset) {
    case 'today':
      return { preset, from: today, to: today };
    case 'yesterday':
      return { preset, from: shift(today, -1), to: shift(today, -1) };
    case 'last_7_days':
      return { preset, from: shift(today, -6), to: today };
    case 'last_30_days':
      return { preset, from: shift(today, -29), to: today };
    case 'this_month':
      return { preset, from: firstOfMonth, to: today };
    case 'last_month': {
      const lastDay = shift(firstOfMonth, -1);
      return { preset, from: `${lastDay.slice(0, 7)}-01`, to: lastDay };
    }
    case 'this_year':
      return { preset, from: `${y}-01-01`, to: today };
    case 'custom': {
      const from = custom?.from;
      const to = custom?.to;
      if (!isIsoDate(from) || !isIsoDate(to)) throw new Error('A custom range needs from and to as YYYY-MM-DD.');
      return from <= to ? { preset, from, to } : { preset, from: to, to: from };
    }
  }
}

// ---- Values -------------------------------------------------------------------

export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  return null;
}

export function aggregate(values: unknown[], fn: Aggregate): unknown {
  if (fn === 'count') return values.filter((v) => v !== null && v !== undefined && v !== '').length;
  if (fn === 'first') return values[0];
  if (fn === 'last') return values[values.length - 1];
  const nums = values.map(toNumber).filter((n): n is number => n !== null);
  if (!nums.length) return null;
  switch (fn) {
    case 'sum':
      return nums.reduce((a, b) => a + b, 0);
    case 'avg':
      return nums.reduce((a, b) => a + b, 0) / nums.length;
    case 'min':
      return Math.min(...nums);
    case 'max':
      return Math.max(...nums);
  }
}

const formatters = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>();

function numberFormat(locale: string, key: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const id = `${locale}|${key}`;
  let f = formatters.get(id) as Intl.NumberFormat | undefined;
  if (!f) {
    try {
      f = new Intl.NumberFormat(locale, { useGrouping: 'always', ...options } as Intl.NumberFormatOptions);
    } catch {
      f = new Intl.NumberFormat(locale, options);
    }
    formatters.set(id, f);
  }
  return f;
}

function dateFormat(locale: string, key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const id = `${locale}|${key}`;
  let f = formatters.get(id) as Intl.DateTimeFormat | undefined;
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options });
    formatters.set(id, f);
  }
  return f;
}

export const EMPTY_VALUE = '–';

/** Formats a value for display. Dates are formatted as written (no time zone shift). */
/** The currency when nothing else says one. */
export const DEFAULT_CURRENCY = 'USD';

/** An IANA time zone this runtime knows, such as America/Bogota. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** A locale this runtime formats numbers and dates in, in its canonical form (es-CO, en-US), or null. */
export function canonicalLocale(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 35) return null;
  try {
    const [canonical] = Intl.getCanonicalLocales(value);
    return canonical && Intl.NumberFormat.supportedLocalesOf([canonical]).length ? canonical : null;
  } catch {
    return null;
  }
}

/** The currencies this runtime knows, read once; null where the runtime cannot list them. */
let knownCurrencies: Set<string> | null | undefined;
const currencyChecks = new Map<string, boolean>();

/**
 * An ISO 4217 currency code this runtime can format, such as EUR, COP or MXN.
 * It runs once per row of money figures, so answers are remembered.
 */
export function isCurrency(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) return false;
  const known = currencyChecks.get(value);
  if (known !== undefined) return known;
  if (knownCurrencies === undefined) {
    try {
      knownCurrencies = new Set(Intl.supportedValuesOf('currency'));
    } catch {
      knownCurrencies = null;
    }
  }
  let ok: boolean;
  if (knownCurrencies) ok = knownCurrencies.has(value);
  else {
    try {
      new Intl.NumberFormat('en', { style: 'currency', currency: value });
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (currencyChecks.size < 1_000) currencyChecks.set(value, ok);
  return ok;
}

export function formatValue(value: unknown, format: Format | undefined, locale: string, currency: string = DEFAULT_CURRENCY): string {
  if (value === null || value === undefined || value === '') return EMPTY_VALUE;
  // "text" is the value as it is: a year or an id is not a quantity to group.
  if (format === 'text') return String(value);
  if (!format) {
    if (typeof value === 'number') return numberFormat(locale, 'num', { maximumFractionDigits: 2 }).format(value);
    return String(value);
  }
  if (format === 'date' || format === 'datetime' || format === 'month') {
    const text = String(value);
    const d = new Date(text.length <= 10 ? `${text}T00:00:00Z` : `${text.replace(' ', 'T')}Z`);
    if (Number.isNaN(d.getTime())) return text;
    if (format === 'date') return dateFormat(locale, 'date', { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
    if (format === 'month') return dateFormat(locale, 'month', { month: 'long', year: 'numeric' }).format(d);
    return dateFormat(locale, 'datetime', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  }
  const n = toNumber(value);
  if (n === null) return String(value);
  switch (format) {
    case 'num':
      return numberFormat(locale, 'num', { maximumFractionDigits: 2 }).format(n);
    case 'int':
      return numberFormat(locale, 'int', { maximumFractionDigits: 0 }).format(n);
    case 'dec1':
      return numberFormat(locale, 'dec1', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n);
    case 'dec2':
      return numberFormat(locale, 'dec2', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
    case 'pct':
      return numberFormat(locale, 'pct', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n / 100);
    case 'ratio':
      return numberFormat(locale, 'pct', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n);
    case 'money':
      // Each currency with its own decimals: two for euros, none for Colombian pesos or yen.
      return numberFormat(locale, `money:${currency}`, { style: 'currency', currency }).format(n);
    case 'money0':
      return numberFormat(locale, `money0:${currency}`, { style: 'currency', currency, minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n);
    case 'eur':
      return numberFormat(locale, 'eur', { style: 'currency', currency: 'EUR', maximumFractionDigits: 2 }).format(n);
    case 'eur0':
      return numberFormat(locale, 'eur0', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n);
    case 'usd':
      return numberFormat(locale, 'usd', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(n);
    case 'compact':
      return numberFormat(locale, 'compact', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
  }
}

// ---- Look -------------------------------------------------------------------

/**
 * How a dashboard reads: a panel of figures and charts; a visual analysis (a
 * narrated document with charts and conclusions); a scrolling story, whose
 * chapters come in as they are scrolled to; or a short animated summary, whose
 * scenes play one after another.
 */
export const PAGE_FORMATS = ['panel', 'report', 'story', 'short'] as const;
export type PageFormat = (typeof PAGE_FORMATS)[number];

export const DENSITIES = ['comfortable', 'compact'] as const;
export type Density = (typeof DENSITIES)[number];

/**
 * Accent colors: [accent, soft background] for the light and the dark theme.
 * Each accent reads as text at 4.5:1 or more on the page and its panels.
 */
export const ACCENTS = {
  emerald: { light: ['#047857', '#e6f4ed'], dark: ['#34d399', '#123228'] },
  blue: { light: ['#2b50d4', '#e8ecfb'], dark: ['#8fa6ff', '#252c4c'] },
  teal: { light: ['#0f766e', '#e0f2f0'], dark: ['#5fd4c4', '#173a37'] },
  violet: { light: ['#6d3fd6', '#efe9fb'], dark: ['#b4a0ff', '#2e2650'] },
  orange: { light: ['#b9470b', '#fbece3'], dark: ['#f59a5b', '#3d2716'] },
  magenta: { light: ['#b5175a', '#fbe7f0'], dark: ['#f27bb0', '#3d1a2b'] },
  graphite: { light: ['#3f4a5a', '#e9ecf0'], dark: ['#b3bccb', '#272c34'] },
} as const satisfies Record<string, { light: readonly [string, string]; dark: readonly [string, string] }>;
export type Accent = keyof typeof ACCENTS;
export const ACCENT_NAMES = Object.keys(ACCENTS) as [Accent, ...Accent[]];

export interface Look {
  format?: PageFormat | undefined;
  /** An accent of its own, over the design system's. */
  accent?: Accent | undefined;
  density?: Density | undefined;
  /** The organization's design system it is drawn with, by id; "platform" for the platform's own look. Left out: the team's. */
  design?: string | undefined;
}

/** A look as a page or a request sends it: only known values are kept. */
export function cleanLook(value: unknown): Look {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const look: Look = {};
  if ((PAGE_FORMATS as readonly unknown[]).includes(v['format'])) look.format = v['format'] as PageFormat;
  if (typeof v['accent'] === 'string' && Object.hasOwn(ACCENTS, v['accent'])) look.accent = v['accent'] as Accent;
  if ((DENSITIES as readonly unknown[]).includes(v['density'])) look.density = v['density'] as Density;
  if (typeof v['design'] === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v['design'])) look.design = v['design'];
  return look;
}
