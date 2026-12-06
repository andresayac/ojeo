import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { SecretBox, hashToken, newToken } from '../src/crypto.js';
import { checkReadOnlySql, findPlaceholders } from '../src/sql-guard.js';
import { checkParamDefs, resolveParams, type ParamDef } from '../src/params.js';
import { slugify } from '../src/admin.js';
import { hashPassword, verifyPassword } from '../src/sessions.js';
import {
  aggregate,
  checkStyle,
  compare,
  evaluate,
  formatValue,
  parseBinding,
  rowMatches,
  parseCondition,
  previousRange,
  resolveDateRange,
  todayIn,
  isCurrency,
} from '../src/shared/template.js';

const DBS = ['sales_es', 'marketing'];

describe('checkReadOnlySql', () => {
  it.each([
    'SELECT 1',
    'select count() from orders',
    'WITH x AS (SELECT 1 AS a) SELECT a FROM x',
    '  (SELECT 1) ',
    'SELECT * FROM sales_es.orders FINAL WHERE _deleted = 0;',
    'SELECT * FROM `marketing`.`spend`',
    'SHOW TABLES FROM sales_es',
    'DESCRIBE TABLE sales_es.orders',
    'EXPLAIN SELECT 1',
    "SELECT 'DROP TABLE x; INSERT INTO y' AS text",
    'SELECT 1 -- ; DROP TABLE x',
    'SELECT number FROM system.numbers LIMIT 5',
    'SELECT o.id FROM orders AS o JOIN customers c ON c.id = o.customer',
    'SELECT * FROM orders WHERE day >= {from:Date}',
  ])('accepts %s', (sql) => {
    expect(() => checkReadOnlySql(sql, DBS)).not.toThrow();
  });

  it('removes the trailing semicolon', () => {
    expect(checkReadOnlySql('SELECT 1;  ', DBS)).toBe('SELECT 1');
  });

  it.each([
    ['INSERT INTO orders VALUES (1)', /Only read queries/],
    ['DROP TABLE orders', /Only read queries/],
    ['ALTER TABLE orders DELETE WHERE 1', /Only read queries/],
    ['SELECT 1; DROP TABLE orders', /one statement/],
    ['SELECT * FROM other_db.orders', /"other_db" is not one of them/],
    ['SELECT * FROM `other_db`.orders', /"other_db" is not one of them/],
    ['SELECT * FROM orders JOIN other.customers USING id', /"other" is not one of them/],
    ["SELECT * FROM url('http://x', CSV)", /url\(\) is not allowed/],
    ["SELECT * FROM remote('h', db.t, 'u', 'p')", /remote\(\) is not allowed/],
    ["SELECT * FROM file('a.csv')", /file\(\) is not allowed/],
    ['SELECT * FROM system.query_log', /system.query_log is not allowed/],
    ['SELECT * FROM `system`.`users`', /is not allowed/],
    ['SELECT * FROM information_schema.tables', /is not allowed/],
    ['SELECT 1 SETTINGS max_execution_time = 0', /SETTINGS clause/],
    ["SELECT 1 INTO OUTFILE 'x.csv'", /INTO OUTFILE/],
    ['   ', /empty/],
  ])('rejects %s', (sql, message) => {
    expect(() => checkReadOnlySql(sql, DBS)).toThrow(message);
  });
});

describe('findPlaceholders', () => {
  it('finds {name:Type} outside strings and comments', () => {
    const found = findPlaceholders(
      "SELECT * FROM t WHERE d >= {from:Date} AND c = {campaign:Nullable(String)} AND x = '{no:String}' -- {neither:Int8}",
    );
    expect([...found.entries()]).toEqual([
      ['from', 'Date'],
      ['campaign', 'Nullable(String)'],
    ]);
  });
});

describe('dataset parameters', () => {
  const defs: ParamDef[] = [
    { name: 'from', type: 'date', default: '2026-11-01' },
    { name: 'campaign', type: 'string', required: false },
    { name: 'minimum', type: 'int', default: 10 },
  ];

  it('uses defaults and coerces values', () => {
    expect(resolveParams(defs, { minimum: '25' })).toEqual({ from: '2026-11-01', campaign: null, minimum: 25 });
  });

  it('rejects unknown and badly typed values', () => {
    expect(() => resolveParams(defs, { other: 1 })).toThrow(/Unknown parameter "other"/);
    expect(() => resolveParams(defs, { from: '2026-13-45' })).toThrow(/must be a date/);
    expect(() => resolveParams(defs, { minimum: 2.5 })).toThrow(/must be an integer/);
  });

  it('normalizes datetimes', () => {
    expect(resolveParams([{ name: 'h', type: 'datetime' }], { h: '2026-11-01T08:30' })).toEqual({ h: '2026-11-01 08:30:00' });
  });

  it('checks declarations against the SQL', () => {
    const sql = 'SELECT * FROM t WHERE d >= {from:Date} AND n > {minimum:UInt32} AND c = {campaign:Nullable(String)}';
    expect(() => checkParamDefs(sql, defs)).not.toThrow();
    expect(() => checkParamDefs(sql, defs.slice(0, 2))).toThrow(/"minimum" is not declared/);
    expect(() => checkParamDefs('SELECT {from:Date}', defs)).toThrow(/never uses it/);
  });
});

describe('secrets, tokens and passwords', () => {
  it('seals and opens secrets', () => {
    const box = new SecretBox(randomBytes(32));
    const sealed = box.seal('db-secret');
    expect(sealed).not.toContain('db-secret');
    expect(box.open(sealed)).toBe('db-secret');
    expect(() => new SecretBox(randomBytes(32)).open(sealed)).toThrow();
  });

  it('creates tokens that are stored only as hashes', () => {
    const { token, prefix, hash } = newToken();
    expect(token.startsWith('pt_')).toBe(true);
    expect(token.startsWith(prefix)).toBe(true);
    expect(hash).toBe(hashToken(token));
    expect(hash).not.toContain(token);
  });

  it('hashes passwords with a salt', async () => {
    const a = await hashPassword('a long password');
    const b = await hashPassword('a long password');
    expect(a).not.toBe(b);
    expect(await verifyPassword('a long password', a)).toBe(true);
    expect(await verifyPassword('another password', a)).toBe(false);
  });
});

describe('slugify', () => {
  it('makes readable identifiers', () => {
    expect(slugify('España')).toBe('espana');
    expect(slugify('  Marketing Perú & Co ')).toBe('marketing-peru-co');
  });
});

describe('template language', () => {
  it('parses bindings with aggregates and formats', () => {
    expect(parseBinding('sales.total', '|sum|num')).toEqual({ path: ['sales', 'total'], aggregate: 'sum', format: 'num' });
    expect(parseBinding('r.rate', '|pct')).toEqual({ path: ['r', 'rate'], format: 'pct' });
    expect(parseBinding('sales.total', '|num|sum')).toMatch(/aggregate/);
    expect(parseBinding('sales.total', '|cash')).toMatch(/Unknown "cash"/);
    expect(parseBinding('count()', '')).toMatch(/cannot be read: write count\(source.column\)/);
  });

  it('reads calculations: figures joined by + - * / with parentheses, aggregates on each figure', () => {
    const b = parseBinding('t.revenue / t.spend', '|dec2');
    expect(b).toEqual({
      path: [],
      format: 'dec2',
      expr: { kind: 'op', op: '/', left: { kind: 'ref', path: ['t', 'revenue'] }, right: { kind: 'ref', path: ['t', 'spend'] } },
    });
    // * and / before + and -; parentheses first; a minus in front.
    const value = (text: string, figures: Record<string, number | null>) => {
      const parsed = parseBinding(text, '');
      if (typeof parsed === 'string' || !parsed.expr) throw new Error(String(parsed));
      return evaluate(parsed.expr, (ref) => figures[`${ref.aggregate ? `${ref.aggregate}:` : ''}${ref.path.join('.')}`]);
    };
    expect(value('t.a + t.b * 2', { 't.a': 1, 't.b': 3 })).toBe(7);
    expect(value('(t.a + t.b) * 2', { 't.a': 1, 't.b': 3 })).toBe(8);
    expect(value('-t.a + 10', { 't.a': 4 })).toBe(6);
    expect(value('t.a - t.b - 1', { 't.a': 10, 't.b': 3 })).toBe(6);
    expect(value('sum(s.spend) / sum(s.sales)', { 'sum:s.spend': 300, 'sum:s.sales': 4 })).toBe(75);
    expect(value('r.sales / r.leads * 100', { 'r.sales': 3, 'r.leads': 40 })).toBe(7.5);
    // Nothing to divide by, or a figure missing: no number, the page shows –.
    expect(value('t.a / t.b', { 't.a': 1, 't.b': 0 })).toBeNull();
    expect(value('t.a / t.b', { 't.a': 1, 't.b': null })).toBeNull();
    expect(value('t.a * 2', { 't.a': 'n/a' as unknown as number })).toBeNull();
    // Numbers as text count, as everywhere else.
    expect(value('t.a + 1', { 't.a': '41' as unknown as number })).toBe(42);
  });

  it('refuses calculations it cannot read, and says how to write them', () => {
    expect(parseBinding('t.a / ', '')).toMatch(/cannot be read: it ends where a figure is missing/);
    expect(parseBinding('(t.a + t.b', '')).toMatch(/"\(" is not closed/);
    expect(parseBinding('t.a ^ 2', '')).toMatch(/"\^" cannot go there/);
    expect(parseBinding('total / 2', '')).toMatch(/"total" is not a reference: write source.column/);
    expect(parseBinding('median(s.a) / 2', '')).toMatch(/"median\(" is not an aggregate/);
    expect(parseBinding('t.a / t.b', '|sum|dec2')).toMatch(/put the aggregate on each figure/);
    expect(parseBinding('t.a / t.b', '|money:t.currency')).toMatch(/one currency/);
    expect(parseBinding('t.a / t.b', '|money:EUR')).toMatchObject({ format: 'money', currency: { code: 'EUR' } });
    const long = Array.from({ length: 13 }, (_, i) => `t.c${i}`).join(' + ');
    expect(parseBinding(long, '')).toMatch(/more than 12 figures/);
    expect(parseBinding(`${'(t.a + '.repeat(60)}1${')'.repeat(60)}`, '')).toMatch(/too long/);
  });

  it('lets a row through a where when its columns match', () => {
    const row = { brand: 'Yoigo', is_total: 0, leads: 12, other: 12 };
    expect(rowMatches('is_total == 0', row)).toBe(true);
    expect(rowMatches('leads > 20', row)).toBe(false);
    expect(rowMatches("brand != ''", row)).toBe(true);
    expect(rowMatches('leads == other', row)).toBe(true);
    expect(rowMatches('missing == 0', row)).toBe(false);
    expect(rowMatches('constructor == 0', row)).toBe(false);
    expect(rowMatches('not a condition', row)).toBe(false);
  });

  it('parses and evaluates conditions', () => {
    const c = parseCondition("r.status == 'won'");
    expect(c).toEqual({ left: ['r', 'status'], op: '==', right: { kind: 'string', value: 'won' } });
    expect(parseCondition('r.sales > 200')?.right).toEqual({ kind: 'number', value: 200 });
    expect(parseCondition('alert(1)')).toBeNull();
    expect(compare('9', '<', 10)).toBe(true);
    expect(compare('b', '>', 'a')).toBe(true);
    expect(compare(null, '==', 0)).toBe(false);
  });

  it('checks styles', () => {
    expect(checkStyle('color: var(--good); width: {{r.share}}%')).toEqual([]);
    expect(checkStyle('position: fixed')[0]).toMatch(/not allowed/);
    expect(checkStyle('background: url(x)')[0]).toMatch(/not allowed/);
  });

  it('resolves date presets', () => {
    const today = '2026-12-03';
    expect(resolveDateRange('last_7_days', today)).toEqual({
      preset: 'last_7_days',
      from: '2026-11-27',
      to: '2026-12-03',
      previous_from: '2026-11-20',
      previous_to: '2026-11-26',
    });
    // 30 days: five whole weeks back, so it starts on the same weekday.
    expect(resolveDateRange('last_month', today)).toEqual({
      preset: 'last_month',
      from: '2026-11-01',
      to: '2026-11-30',
      previous_from: '2026-09-27',
      previous_to: '2026-10-26',
    });
    expect(resolveDateRange('this_year', today).from).toBe('2026-01-01');
    expect(resolveDateRange('custom', today, { from: '2026-12-01', to: '2026-11-01' })).toMatchObject({
      preset: 'custom',
      from: '2026-11-01',
      to: '2026-12-01',
    });
    // By default, 1-22 Nov compares with the 22 days that start 4 weeks earlier.
    expect(previousRange('2026-11-01', '2026-11-22')).toEqual({ previous_from: '2026-10-04', previous_to: '2026-10-25' });
    expect(new Date('2026-10-04T00:00:00Z').getUTCDay()).toBe(new Date('2026-11-01T00:00:00Z').getUTCDay());
    expect(() => resolveDateRange('custom', today, { from: 'yesterday' })).toThrow();
    expect(todayIn('Europe/Madrid', new Date('2026-12-03T23:30:00Z'))).toBe('2026-12-04');
  });

  it('compares a period the way the filter says', () => {
    expect(previousRange('2026-11-01', '2026-11-22', 'previous')).toEqual({ previous_from: '2026-10-10', previous_to: '2026-10-31' });
    expect(previousRange('2026-11-01', '2026-11-22', 'month')).toEqual({ previous_from: '2026-10-01', previous_to: '2026-10-22' });
    // A whole month compares with the whole month before, whatever their lengths.
    expect(previousRange('2026-11-01', '2026-11-30', 'month')).toEqual({ previous_from: '2026-10-01', previous_to: '2026-10-31' });
    expect(previousRange('2026-03-01', '2026-03-31', 'month')).toEqual({ previous_from: '2026-02-01', previous_to: '2026-02-28' });
    // The 31st of a month with no 31st before it becomes its last day; January goes back to December.
    expect(previousRange('2026-03-15', '2026-03-31', 'month')).toEqual({ previous_from: '2026-02-15', previous_to: '2026-02-28' });
    expect(previousRange('2026-01-05', '2026-01-10', 'month')).toEqual({ previous_from: '2025-12-05', previous_to: '2025-12-10' });
    expect(previousRange('2028-02-01', '2028-02-29', 'year')).toEqual({ previous_from: '2027-02-01', previous_to: '2027-02-28' });
    expect(resolveDateRange('last_month', '2026-12-04', undefined, 'year')).toMatchObject({ from: '2026-11-01', previous_from: '2025-11-01', previous_to: '2025-11-30' });
  });

  it('formats and aggregates values', () => {
    expect(formatValue(1284, 'num', 'en-US')).toBe('1,284');
    expect(formatValue(1284, 'num', 'es-ES')).toBe('1.284');
    expect(formatValue(8.4, 'pct', 'en-US')).toBe('8.4%');
    expect(formatValue(0.084, 'ratio', 'en-US')).toBe('8.4%');
    expect(formatValue('2026-11-05', 'date', 'en-US')).toBe('Nov 5, 2026');
    expect(formatValue(null, 'num', 'en-US')).toBe('–');
    expect(formatValue('12', 'int', 'en-US')).toBe('12');
    // Money in any currency; the fixed euro and dollar formats stay as they were.
    expect(formatValue(1234.5, 'money', 'en-US', 'MXN')).toBe('MX$1,234.50');
    expect(formatValue(1234.5, 'money0', 'en-US', 'GBP')).toBe('£1,235');
    expect(formatValue(1234.5, 'money', 'en-US')).toBe('$1,234.50');
    // Each currency keeps its usual decimals.
    expect(formatValue(1520000.5, 'money', 'en-US', 'COP')).toBe('COP 1,520,001');
    expect(formatValue(1520000.5, 'money', 'en-US', 'JPY')).toBe('¥1,520,001');
    expect(formatValue(1234.5, 'eur', 'en-US', 'MXN')).toBe('€1,234.50');
    expect(isCurrency('COP')).toBe(true);
    expect(isCurrency('cop')).toBe(false);
    expect(isCurrency('EURO')).toBe(false);
    expect(aggregate([1, '2', null, 3], 'sum')).toBe(6);
    expect(aggregate([1, 2, 3], 'avg')).toBe(2);
    expect(aggregate(['a', null, 'b'], 'count')).toBe(2);
  });
});

describe('money in many currencies', () => {
  it('reads a currency fixed or from a column, and nothing else', async () => {
    const { parseFormatSpec, currencyCodes } = await import('../src/shared/template.js');
    expect(parseFormatSpec('money')).toEqual({ format: 'money' });
    expect(parseFormatSpec('money0:COP')).toEqual({ format: 'money0', currency: { code: 'COP' } });
    expect(parseFormatSpec('money:currency')).toEqual({ format: 'money', currency: { path: ['currency'] } });
    expect(parseFormatSpec('money:r.currency')).toEqual({ format: 'money', currency: { path: ['r', 'currency'] } });
    expect(parseFormatSpec('num:EUR')).toBeNull();
    expect(parseFormatSpec('money:EU')).toBeNull();
    expect(parseFormatSpec('money:a.b.c')).toBeNull();
    expect(parseFormatSpec('money:EUR:x')).toBeNull();
    expect(parseBinding('r.spend', '|money:r.currency')).toEqual({ path: ['r', 'spend'], format: 'money', currency: { path: ['r', 'currency'] } });
    expect(parseBinding('t.spend', '|sum|money0:MXN')).toEqual({ path: ['t', 'spend'], aggregate: 'sum', format: 'money0', currency: { code: 'MXN' } });
    expect(parseBinding('t.spend', '|pct:EUR')).toMatch(/Only money and money0 take a currency/);
    expect(currencyCodes([{ c: 'cop' }, { c: 'EUR' }, { c: 'COP' }, { c: null }, { c: 'euros' }], 'c')).toEqual(['COP', 'EUR']);
  });
});
