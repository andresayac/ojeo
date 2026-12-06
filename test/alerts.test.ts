import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createToken, createUser, setMember } from '../src/admin.js';
import { authenticate, type Principal } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import type { DashboardDoc } from '../src/dashboards/validate.js';
import type { Mailer, MailMessage } from '../src/mail.js';
import { alertEvent, checkCondition, compare, pageFigures, parseCondition, type AlertCondition } from '../src/schedules/alerts.js';
import { runDueSchedules, Schedules } from '../src/schedules/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, fakeSales, sampleDashboard, type World } from './helpers.js';

/**
 * Alerts: a delivery with a condition on the dashboard's figures, checked at
 * its time and sent only when it starts to hold (and, as chosen, while it
 * holds and when it stops). A reconciliation check is two figures that should
 * match.
 *
 * Team demo/spain: Ana (lead), Luis (viewer), Marta (editor). The dashboard
 * "sales" has two sources: sales (a count per campaign, 0 to 60, 210 in all)
 * and billing (what billing counted; the same until a test changes it).
 */

let world: World;
let sales = fakeSales;
let billing = fakeSales;
const who: Record<string, Principal> = {};
const outbox: MailMessage[] = [];
const mailer: Mailer = { send: async (m) => void outbox.push(m) };
const schedules = (name: string) => new Schedules(world.services, who[name]!, mailer);
const rowsOf = (values: number[]) => () => values.map((v, i) => [`campaign_${i}`, v]);

const doc = (): DashboardDoc =>
  ({
    ...sampleDashboard(),
    data: {
      sales: { dataset: 'sales_by_campaign', params: { from: '{{filters.period.from}}' } },
      billing: { dataset: 'billing_by_campaign', label: 'Billing', params: { from: '{{filters.period.from}}' } },
    },
  }) as DashboardDoc;

/** The data a check reads, as the dashboard has it. */
const data = (values: number[]) => ({ sales: { columns: [{ name: 'campaign' }, { name: 'sales' }], rows: rowsOf(values)() } });
const region = { locale: 'en', currency: 'EUR' };

/** Runs what is due when the alert's next check comes. */
const runNext = async (id: string, m: Mailer = mailer) => {
  const [row] = await world.db.query<{ next_run_at: Date }>('SELECT next_run_at FROM dashboard_schedules WHERE id = $1', [id]);
  return runDueSchedules(world.services, m, new Date(new Date(row!.next_run_at).getTime() + 60_000));
};
const stateOf = async (id: string) =>
  (
    await world.db.query<{ alert_state: string | null; last_status: string | null; last_error: string | null; alert_sent_at: Date | null }>(
      'SELECT alert_state, last_status, last_error, alert_sent_at FROM dashboard_schedules WHERE id = $1',
      [id],
    )
  )[0]!;

const below100 = {
  kind: 'threshold',
  figure: { source: 'sales', column: 'sales', aggregate: 'sum', label: 'Sales', format: 'num' },
  op: 'below',
  value: 100,
};
const alertInput = (condition: unknown, over: Record<string, unknown> = {}) => ({
  frequency: 'hourly',
  hour: 0,
  filters: { period: 'today' },
  recipients: ['ana@demo.com', 'luis@demo.com'],
  condition,
  ...over,
});

beforeAll(async () => {
  world = await buildWorld({ rows: (sql) => (sql.includes('sum(') ? billing() : sales()) });
  await createUser(world.db, { email: 'marta@demo.com', name: 'Marta' });
  await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
  for (const [key, email] of [
    ['ana', 'ana@demo.com'],
    ['marta', 'marta@demo.com'],
  ] as const) {
    who[key] = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email })).token))!;
  }
  const workspace = new Workspace(world.services, who['ana']!);
  await workspace.saveDataset(DATASET);
  await workspace.saveDataset({ ...DATASET, name: 'billing_by_campaign', description: 'Sales per campaign as billing counts them.', sql: DATASET.sql.replace('count()', 'sum(1)') });
  const boards = new Dashboards(world.services, who['marta']!);
  const saved = await boards.save({ name: 'sales', doc: doc(), source: 'web' });
  await boards.publish('sales', 'team', saved.version);
});
afterAll(async () => {
  await world?.db.close();
});

describe('a condition', () => {
  it('is read from a request: a figure of the dashboard against a threshold, or two that should match', () => {
    expect(parseCondition(doc(), null)).toBeNull();
    expect(parseCondition(doc(), below100)).toEqual({
      kind: 'threshold',
      figure: { source: 'sales', column: 'sales', aggregate: 'sum', label: 'Sales', format: 'num', order: null },
      op: 'below',
      value: 100,
      repeat: false,
      recovery: true,
    });
    const match = parseCondition(doc(), { kind: 'match', figure: { source: 'sales', aggregate: 'count' }, other: { source: 'billing', aggregate: 'count' }, tolerance: 2, unit: 'percent' });
    expect(match).toMatchObject({ kind: 'match', figure: { column: null, aggregate: 'count' }, other: { source: 'billing' }, tolerance: 2, unit: 'percent' });
    expect(() => parseCondition(doc(), { ...below100, figure: { ...below100.figure, source: 'nope' } })).toThrow(/no data source "nope"/);
    expect(() => parseCondition(doc(), { ...below100, figure: { source: 'sales', aggregate: 'sum' } })).toThrow(/column is needed to work out sum/);
    expect(() => parseCondition(doc(), { ...below100, figure: { ...below100.figure, format: 'shiny' } })).toThrow(/"shiny" is not a format/);
    expect(() => parseCondition(doc(), { ...below100, value: '100' })).toThrow(/threshold must be a number/);
    expect(() => parseCondition(doc(), { ...below100, op: 'near' })).toThrow(/op must be one of/);
    expect(() => parseCondition(doc(), { kind: 'match', figure: below100.figure, other: below100.figure, tolerance: -1 })).toThrow(/difference allowed/);
    expect(() => parseCondition(doc(), { kind: 'trend' })).toThrow(/threshold or match/);
  });

  it('offers the page’s key figures, as the page works them out', () => {
    expect(pageFigures(doc())).toEqual([{ source: 'sales', column: 'sales', aggregate: 'sum', label: 'Sales', format: 'num', order: null }]);
    const trend = { ...doc(), html: '<pt-sparkline label="Daily {{x}}" data="sales" x="campaign" y="sales"></pt-sparkline><pt-kpi data="nope" value="x"></pt-kpi>' };
    expect(pageFigures(trend as DashboardDoc)).toEqual([{ source: 'sales', column: 'sales', aggregate: 'last', label: 'Daily', format: null, order: 'campaign' }]);
  });

  it('keeps a key figure’s where: the alert adds up the same rows as the page', () => {
    const filtered = { ...doc(), html: '<pt-kpi label="Sales" data="sales" value="sales" aggregate="sum" where="sales < 30"></pt-kpi>' } as DashboardDoc;
    const [figure] = pageFigures(filtered);
    expect(figure).toMatchObject({ source: 'sales', column: 'sales', aggregate: 'sum', where: 'sales < 30' });
    const c = parseCondition(filtered, { ...below100, figure })!;
    expect(c.kind === 'threshold' && c.figure.where).toBe('sales < 30');
    // 10 + 20, not 100: the 30 and the 40 are left out.
    expect(checkCondition(c, data([10, 20, 30, 40]), region)).toMatchObject({ holds: true, values: [{ value: 30 }] });
    expect(() => parseCondition(filtered, { ...below100, figure: { ...figure, where: 'sales <' } })).toThrow(/where/);
  });

  it('holds or not against the data, and says why it cannot be told', () => {
    const c = parseCondition(doc(), below100)!;
    expect(checkCondition(c, data([10, 20, 30, 40]), region)).toEqual({
      values: [{ label: 'Sales', value: 100, text: '100', problem: null }],
      holds: false,
      difference: null,
      limit: '100',
    });
    expect(checkCondition(c, data([10, 20]), region)).toMatchObject({ holds: true, values: [{ value: 30 }] });
    // Nothing to add up is 0; an average of nothing has no value.
    expect(checkCondition(c, data([]), region)).toMatchObject({ holds: true, values: [{ value: 0 }] });
    const avg = parseCondition(doc(), { ...below100, figure: { ...below100.figure, aggregate: 'avg' } })!;
    expect(checkCondition(avg, data([]), region)).toMatchObject({ holds: null, values: [{ problem: 'no_value' }] });
    const other = parseCondition(doc(), { ...below100, figure: { ...below100.figure, column: 'amount' } })!;
    expect(checkCondition(other, data([1]), region)).toMatchObject({ holds: null, values: [{ problem: 'no_column', missing: 'amount' }] });
    expect(checkCondition(c, { sales: { error: 'The database did not answer.' } }, region)).toMatchObject({ holds: null, values: [{ problem: 'source_failed' }] });
    // Money in the figure's format, the threshold too.
    const money = parseCondition(doc(), { ...below100, figure: { ...below100.figure, format: 'money:EUR' } })!;
    expect(checkCondition(money, data([1234.5]), region)).toMatchObject({ values: [{ text: '€1,234.50' }], limit: '€100.00' });
  });

  it('compares as people mean it, decimals and all', () => {
    expect(compare(0.1 + 0.2, 'equals', 0.3)).toBe(true);
    expect(compare(100, 'above', 100)).toBe(false);
    expect(compare(100, 'at_least', 100)).toBe(true);
    expect(compare(99.5, 'below', 100)).toBe(true);
    expect(compare(100, 'at_most', 100)).toBe(true);
    expect(compare(3, 'not_equals', 3)).toBe(false);
  });

  it('checks that two figures match within an amount or a share', () => {
    const figure = { source: 'sales', column: 'sales', aggregate: 'sum', label: 'Shop' };
    const other = { source: 'billing', column: 'sales', aggregate: 'sum', label: 'Billing' };
    const both = (a: number[], b: number[]) => ({ ...data(a), billing: data(b).sales });
    const exact = parseCondition(doc(), { kind: 'match', figure, other })!;
    expect(checkCondition(exact, both([10, 20], [10, 20]), region)).toMatchObject({ holds: false, difference: { text: '0', percent: '0.0%' } });
    expect(checkCondition(exact, both([10, 21], [10, 20]), region)).toMatchObject({ holds: true, difference: { text: '1', percent: '3.3%' }, limit: '0' });
    const share = parseCondition(doc(), { kind: 'match', figure, other, tolerance: 5, unit: 'percent' })!;
    expect(checkCondition(share, both([10, 21], [10, 20]), region)).toMatchObject({ holds: false, limit: '5.0%' });
    expect(checkCondition(share, both([10, 30], [10, 20]), region)).toMatchObject({ holds: true });
    // Of nothing, any difference is too much.
    expect(checkCondition(share, both([1], [0]), region)).toMatchObject({ holds: true, difference: { percent: null } });
    expect(checkCondition(share, { ...data([1]), billing: { error: 'x' } }, region)).toMatchObject({ holds: null });
  });

  it('calls for an email when it starts to hold, again only if asked, and when it stops if asked', () => {
    const c = parseCondition(doc(), below100) as AlertCondition;
    expect(alertEvent(c, null, true)).toBe('firing');
    expect(alertEvent(c, 'ok', true)).toBe('firing');
    expect(alertEvent(c, 'firing', true)).toBeNull();
    expect(alertEvent({ ...c, repeat: true }, 'firing', true)).toBe('firing');
    expect(alertEvent(c, 'firing', false)).toBe('resolved');
    expect(alertEvent({ ...c, recovery: false }, 'firing', false)).toBeNull();
    expect(alertEvent(c, null, false)).toBeNull();
  });
});

describe('setting an alert', () => {
  it('offers the dashboard’s figures and sources', async () => {
    const page = await schedules('marta').forDashboard('sales');
    expect(page.figures).toEqual(pageFigures(doc()));
    expect(page.sources).toEqual([
      { name: 'sales', label: 'sales' },
      { name: 'billing', label: 'Billing' },
    ]);
  });

  it('checks every hour only with a condition, and refuses a column the data does not have', async () => {
    await expect(schedules('marta').create('sales', alertInput(null))).rejects.toThrow(/Only alerts are checked every hour/);
    await expect(schedules('marta').create('sales', alertInput({ ...below100, figure: { ...below100.figure, column: 'amount' } }))).rejects.toThrow(
      /The data source "sales" has no column "amount". Its columns: campaign, sales/,
    );
  });

  it('shows the columns it can read and how the condition stands now, saving nothing', async () => {
    const page = await schedules('marta').check('sales', { filters: { period: 'today' }, sources: ['billing', 'nope'], condition: below100 });
    expect(page).toEqual({
      columns: { billing: ['campaign', 'sales'], sales: ['campaign', 'sales'] },
      check: { values: [{ label: 'Sales', value: 210, text: '210', problem: null }], holds: false, difference: null, limit: '100' },
    });
    expect(await schedules('marta').check('sales', {})).toEqual({ columns: {}, check: null });
    expect((await schedules('marta').forDashboard('sales')).schedules).toEqual([]);
  });
});

describe('an alert', () => {
  let id = '';

  it('is checked every hour and sends nothing while its condition does not hold', async () => {
    const s = await schedules('marta').create('sales', alertInput(below100));
    id = s.id;
    expect(s).toMatchObject({ frequency: 'hourly', condition: { kind: 'threshold', op: 'below', value: 100 }, alert: { state: null, check: null, sent_at: null } });
    // At the start of an hour.
    expect(new Date(s.next_run_at!).getUTCMinutes()).toBe(0);
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 0, failed: 0 });
    expect(outbox).toEqual([]);
    expect(await stateOf(id)).toMatchObject({ alert_state: 'ok', last_status: 'checked', last_error: null, alert_sent_at: null });
    const [view] = (await schedules('marta').forDashboard('sales')).schedules;
    expect(view!.alert).toMatchObject({ state: 'ok', check: { holds: false, values: [{ text: '210' }] } });
  });

  it('goes to each person when the figure crosses the threshold, once', async () => {
    sales = rowsOf([10, 20, 30]);
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 1, failed: 0 });
    expect(outbox.map((m) => m.to).sort()).toEqual(['ana@demo.com', 'luis@demo.com']);
    const mail = outbox[0]!;
    expect(mail.subject).toBe('⚠ Sales is below 100 · Sales');
    expect(mail.text).toContain('⚠ Sales is below 100\nSales: 60');
    expect(mail.text).toContain('Checked every hour (Europe/Madrid), because Marta set this alert in Spain.');
    expect(mail.html).toContain('#fffbeb');
    expect(await stateOf(id)).toMatchObject({ alert_state: 'firing', last_status: 'sent' });
    // Still below at the next check: nothing more.
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 0, failed: 0 });
    expect(outbox).toEqual([]);
    expect(await stateOf(id)).toMatchObject({ alert_state: 'firing', last_status: 'checked' });
  });

  it('says so when it stops holding', async () => {
    sales = fakeSales;
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 1, failed: 0 });
    expect(outbox[0]!.subject).toBe('✓ Resolved: Sales is below 100 · Sales');
    expect(outbox[0]!.text).toContain('Sales: 210');
    expect(outbox[0]!.html).toContain('#ecfdf5');
    expect(await stateOf(id)).toMatchObject({ alert_state: 'ok' });
  });

  it('keeps its state when the figure cannot be read, and tries again', async () => {
    sales = () => {
      throw new Error('connection refused');
    };
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 0, failed: 1 });
    expect(await stateOf(id)).toMatchObject({ alert_state: 'ok', last_status: 'failed', last_error: 'figure_failed' });
    expect(outbox).toEqual([]);
    sales = rowsOf([1]);
    expect(await runNext(id)).toEqual({ sent: 1, failed: 0 });
    expect(await stateOf(id)).toMatchObject({ alert_state: 'firing', last_error: null });
  });

  it('sends it again at the next check when the mail server refused it', async () => {
    const changed = await schedules('marta').update(id, { condition: { ...below100, value: 5 } });
    // Checking something else starts over.
    expect(changed.alert).toMatchObject({ state: null, check: null });
    sales = fakeSales;
    expect(await runNext(id)).toEqual({ sent: 0, failed: 0 });
    sales = rowsOf([1]);
    const broken: Mailer = { send: () => Promise.reject(new Error('421 try later')) };
    expect(await runNext(id, broken)).toEqual({ sent: 0, failed: 1 });
    expect(await stateOf(id)).toMatchObject({ alert_state: 'ok', last_error: 'send_failed' });
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 1, failed: 0 });
    expect(outbox[0]!.subject).toBe('⚠ Sales is below 5 · Sales');
  });

  it('repeats while it holds when asked, and stays quiet when it stops if not', async () => {
    await schedules('marta').update(id, { condition: { ...below100, value: 5, repeat: true, recovery: false } });
    outbox.length = 0;
    await runNext(id);
    await runNext(id);
    expect(outbox).toHaveLength(4);
    sales = fakeSales;
    outbox.length = 0;
    expect(await runNext(id)).toEqual({ sent: 0, failed: 0 });
    expect(outbox).toEqual([]);
  });

  it('is sent as a test to the person asking, saying how it stands now', async () => {
    outbox.length = 0;
    expect(await schedules('ana').test(id)).toEqual({ sent: true, to: 'ana@demo.com', holds: false });
    expect(outbox[0]!.subject).toBe('[Test] Sales is below 5 · Sales');
    expect(outbox[0]!.text).toContain('Right now this does not hold: Sales is below 5');
    expect(outbox[0]!.text).toContain('the alert goes to the people chosen when its condition starts to hold');
  });

  it('becomes a plain delivery again without its condition, which cannot then be hourly', async () => {
    await expect(schedules('marta').update(id, { condition: null })).rejects.toThrow(/Only alerts are checked every hour/);
    const plain = await schedules('marta').update(id, { condition: null, frequency: 'daily', hour: 8 });
    expect(plain).toMatchObject({ frequency: 'daily', condition: null, alert: null });
    await schedules('marta').remove(id);
  });
});

describe('a reconciliation check', () => {
  it('tells when two sources stop matching, with how far apart they are', async () => {
    const figure = { source: 'sales', column: 'sales', aggregate: 'sum', label: 'Shop orders' };
    const other = { source: 'billing', column: 'sales', aggregate: 'sum' };
    const s = await schedules('marta').create('sales', alertInput({ kind: 'match', figure, other, tolerance: 1, unit: 'percent' }, { frequency: 'daily', hour: 7 }));
    sales = fakeSales;
    billing = fakeSales;
    outbox.length = 0;
    expect(await runNext(s.id)).toEqual({ sent: 0, failed: 0 });
    billing = rowsOf([0, 10, 20, 30, 40, 50, 50]);
    expect(await runNext(s.id)).toEqual({ sent: 1, failed: 0 });
    const mail = outbox[0]!;
    expect(mail.subject).toBe('⚠ Shop orders and Sum of sales (Billing) do not match · Sales');
    expect(mail.text).toContain('Shop orders: 210\nSum of sales (Billing): 200\nDifference: 10 (5.0%) · allowed: 1.0%');
    expect(mail.text).toContain('Checked every day at 07:00 (Europe/Madrid), because Marta set this alert in Spain.');
  });
});
