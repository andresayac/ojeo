import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConnection } from '../src/admin.js';
import { authenticate, type Principal } from '../src/auth.js';
import { deleteDataset, renameDataset, setCertified, teamDatasets } from '../src/catalog.js';
import { Dashboards } from '../src/dashboards/service.js';
import { MemoryResults } from '../src/results.js';
import { findDatasetRefs } from '../src/sql-guard.js';
import { MAX_BASE_DEPTH, Workspace } from '../src/workspace.js';
import { buildWorld, sampleDashboard, type World } from './helpers.js';

/**
 * Datasets built on others ({{dataset:name}} in their SQL), so a team's rules
 * live in one place: a change to a base reaches every dataset built on it.
 *
 * Team demo/spain: Ana (lead), Luis (viewer), connection "replica".
 */

let world: World;
let ana: Principal;
let ws: Workspace;
let boards: Dashboards;

const VALID = {
  name: 'valid_orders',
  description: 'Orders that count: not cancelled, not tests.',
  sql: "SELECT campaign, day FROM orders WHERE status = 'valid' AND day >= {from:Date}",
  parameters: [{ name: 'from', type: 'date' as const, default: '2026-11-01' }],
};
const VALID_V2 = "SELECT campaign, day FROM orders WHERE status IN ('valid', 'late') AND day >= {from:Date}";
const BY_CAMPAIGN = {
  name: 'orders_by_campaign',
  description: 'Valid orders per campaign.',
  sql: 'SELECT o.campaign AS campaign, count() AS sales FROM {{dataset:valid_orders}} AS o GROUP BY o.campaign;',
};
const FROM = [{ name: 'from', type: 'date' as const, default: '2026-10-01' }];

/** The SQL and parameters of the last query the connection ran. */
const last = () => world.calls.at(-1)!;
const nested = (sql: string) => `(\n${sql}\n)`;

beforeAll(async () => {
  world = await buildWorld();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  ws = new Workspace({ ...world.services, results: new MemoryResults() }, ana);
  boards = new Dashboards({ ...world.services, results: new MemoryResults() }, ana);
  await ws.saveDataset(VALID);
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('a reference to a dataset in SQL', () => {
  it('is found in any dialect, never inside a string or a comment', () => {
    const sql = "SELECT * FROM {{dataset:a}} x JOIN {{ dataset : b }} y ON 1 WHERE z = '{{dataset:c}}' -- {{dataset:d}}\n/* {{dataset:e}} */";
    for (const dialect of ['clickhouse', 'postgres', 'mysql', 'duckdb'] as const) {
      expect(findDatasetRefs(sql, dialect).map((r) => r.name)).toEqual(['a', 'b']);
    }
  });
});

describe('a dataset built on another', () => {
  it('runs the base’s query inside its own, and is stored as written', async () => {
    const saved = await ws.saveDataset({ ...BY_CAMPAIGN, parameters: FROM });
    expect(saved).toMatchObject({ status: 'created', version: 1, built_on: ['valid_orders'], connection: 'replica' });
    // Tried with the base written in, the value of "from" going to it.
    expect(last().sql).toBe(BY_CAMPAIGN.sql.replace('{{dataset:valid_orders}}', nested(VALID.sql)).replace(/;$/, ''));
    expect(last().options.params).toEqual({ from: '2026-10-01' });
    const detail = await ws.datasetDetail(BY_CAMPAIGN.name);
    expect(detail).toMatchObject({ sql: BY_CAMPAIGN.sql.replace(/;$/, ''), built_on: ['valid_orders'] });
    expect((await ws.listDatasets()).datasets.find((d) => d.name === BY_CAMPAIGN.name)).toMatchObject({ built_on: ['valid_orders'] });
  });

  it('keeps a base’s parameter at its default unless it declares one of the same name', async () => {
    await ws.saveDataset({ name: 'campaigns_all', sql: 'SELECT DISTINCT campaign FROM {{dataset:valid_orders}}' });
    expect(last().options.params).toEqual({ from: '2026-11-01' });
    await ws.runDataset({ name: 'campaigns_all' });
    expect(last().options.params).toEqual({ from: '2026-11-01' });
    await expect(ws.runDataset({ name: 'campaigns_all', params: { from: '2026-01-01' } })).rejects.toThrow(/Unknown parameter "from"/);
    // Declared, its value goes to the base.
    await ws.runDataset({ name: BY_CAMPAIGN.name, params: { from: '2026-01-01' } });
    expect(last().options.params).toEqual({ from: '2026-01-01' });
    // Of the same type, or the value could not go to both.
    await expect(ws.saveDataset({ ...BY_CAMPAIGN, name: 'wrong_type', parameters: [{ name: 'from', type: 'string', default: 'x' }] })).rejects.toMatchObject({
      code: 'dataset.base_param_type',
    });
  });

  it('is refused on itself, in a circle, too deep, on a dataset that does not exist or reads another connection', async () => {
    await expect(ws.saveDataset({ name: 'loop', sql: 'SELECT * FROM {{dataset:loop}}' })).rejects.toMatchObject({ code: 'dataset.base_cycle' });
    await expect(ws.saveDataset({ ...VALID, sql: 'SELECT campaign, day FROM {{dataset:orders_by_campaign}}', parameters: [] })).rejects.toMatchObject({
      code: 'dataset.base_cycle',
      message: expect.stringContaining('valid_orders → orders_by_campaign → valid_orders'),
    });
    await expect(ws.saveDataset({ name: 'nothing', sql: 'SELECT * FROM {{dataset:nope}}' })).rejects.toMatchObject({ code: 'dataset.base_missing' });

    let below = 'valid_orders';
    for (let i = 1; i <= MAX_BASE_DEPTH; i++) {
      await ws.saveDataset({ name: `level_${i}`, sql: `SELECT * FROM {{dataset:${below}}}` });
      below = `level_${i}`;
    }
    await expect(ws.saveDataset({ name: 'too_deep', sql: `SELECT * FROM {{dataset:${below}}}` })).rejects.toMatchObject({ code: 'dataset.base_depth' });

    await createConnection(world.db, world.services.pool.box, {
      kind: 'clickhouse',
      url: 'http://ch2.local:8123',
      team: 'demo/spain',
      name: 'archive',
      username: 'reader_es',
      password: 'secret-spain',
      databases: ['sales_es'],
    });
    await expect(ws.saveDataset({ name: 'elsewhere', connection: 'archive', sql: 'SELECT * FROM {{dataset:valid_orders}}' })).rejects.toMatchObject({
      code: 'dataset.base_connection',
    });
    // With two connections, one built on a dataset reads the base's when it names none.
    expect(await ws.saveDataset({ name: 'same_place', sql: 'SELECT count() AS n FROM {{dataset:valid_orders}}' })).toMatchObject({ connection: 'replica' });
  });

  it('can be queried freely with the base’s rules', async () => {
    await ws.runQuery({ sql: "SELECT count() AS n FROM {{dataset:valid_orders}} WHERE campaign != '{{dataset:not_a_dataset}}'" });
    expect(last().sql).toBe(`SELECT count() AS n FROM ${nested(VALID.sql)} WHERE campaign != '{{dataset:not_a_dataset}}'`);
    expect(last().options.params).toEqual({ from: '2026-11-01' });
    await ws.runQuery({ sql: 'SELECT count() AS n FROM {{dataset:valid_orders}}', params: { from: '2026-02-01' } });
    expect(last().options.params).toEqual({ from: '2026-02-01' });
  });
});

describe('a change to a base’s rules', () => {
  it('reaches drafts at once, and published dashboards when they are published again', async () => {
    await boards.save({ name: 'campaigns', doc: sampleDashboard(BY_CAMPAIGN.name), source: 'mcp' });
    await boards.publish('campaigns', 'team', 1);
    const pins = (await world.db.query<{ dataset_pins: Record<string, { version: number }> }>(
      "SELECT v.dataset_pins FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id WHERE d.slug = 'campaigns' AND v.version = 1",
    ))[0]!.dataset_pins;
    // The base is pinned with the dataset the page reads.
    expect(Object.keys(pins).sort()).toEqual([BY_CAMPAIGN.name, 'valid_orders']);

    await boards.data('campaigns', 'draft', {});
    expect(last().sql).toContain(VALID.sql);
    expect(await ws.saveDataset({ ...VALID, connection: 'replica', sql: VALID_V2 })).toMatchObject({ version: 2, note: expect.stringContaining('"Sales"') });
    // The draft is not served what was kept from before the change.
    const before = world.calls.length;
    await boards.data('campaigns', 'draft', {});
    expect(world.calls.length).toBe(before + 1);
    expect(last().sql).toContain(VALID_V2);
    // The published page keeps the rules it was published with: the rows read before the change are its own.
    await boards.data('campaigns', 'published', {});
    expect(world.calls.length).toBe(before + 1);
    await boards.data('campaigns', 'published', {}, undefined, { fresh: true });
    expect(world.calls.length).toBe(before + 2);
    expect(last().sql).toContain(VALID.sql);
    expect((await boards.sourceInfo('campaigns', 'published', 'sales')).based_on).toEqual([{ name: 'valid_orders', certified: false }]);
  });
});

describe('a base, for a team lead', () => {
  it('shows what it is built on and what is built on it, and stays while others are built on it', async () => {
    const all = await teamDatasets(world.db, ana.teamId);
    expect(all.find((d) => d.name === 'valid_orders')).toMatchObject({ based_on: [], base_of: expect.arrayContaining([BY_CAMPAIGN.name, 'campaigns_all', 'level_1', 'same_place']) });
    expect(all.find((d) => d.name === BY_CAMPAIGN.name)).toMatchObject({ based_on: ['valid_orders'], base_of: [] });
    await expect(deleteDataset(world.db, ana.teamId, 'level_4')).rejects.toMatchObject({ code: 'dataset.is_base', message: expect.stringContaining('level_5') });
    await expect(renameDataset(world.db, ana.teamId, 'level_4', 'level_four')).rejects.toMatchObject({ code: 'dataset.is_base_rename' });
    // The last of a chain goes, and then the one below it can.
    await deleteDataset(world.db, ana.teamId, 'level_5');
    await deleteDataset(world.db, ana.teamId, 'level_4');

    await setCertified(world.db, ana.teamId, 'valid_orders', ana.userId);
    expect((await boards.sourceInfo('campaigns', 'draft', 'sales')).based_on).toEqual([{ name: 'valid_orders', certified: true }]);
  });
});
