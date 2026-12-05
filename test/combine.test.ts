import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addAreaMember, createArea } from '../src/admin.js';
import { authenticate, type Principal } from '../src/auth.js';
import { datasetRuns } from '../src/catalog.js';
import { setAreaAccess } from '../src/connection-access.js';
import { fileConnector } from '../src/connectors/files.js';
import { importTable } from '../src/imports.js';
import { MemoryResults } from '../src/results.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, type World } from './helpers.js';

/**
 * Combining datasets of several connections (CON-6): a dataset on the
 * connection of imported files selects from a dataset of another connection
 * ({{dataset:name}}); that one runs on its own connection, as the person may
 * read it there, and its rows are joined in DuckDB with the files.
 *
 * Team demo/spain: Ana (lead), Luis (viewer). The fake ClickHouse ("replica")
 * answers every query with campaign_0 … campaign_6 and their sales (0, 10, … 60).
 */

let world: World;
let ana: Principal;
let luis: Principal;
let ws: Workspace;

const COMBINED = {
  name: 'sales_vs_budget',
  description: 'Sales of each campaign against its budget.',
  connection: 'files',
  sql: 'SELECT s.campaign, s.sales, b.budget FROM {{dataset:sales_by_campaign}} AS s JOIN budgets AS b ON b.campaign = s.campaign ORDER BY s.campaign',
};

beforeAll(async () => {
  world = await buildWorld();
  world.services = { ...world.services, results: new MemoryResults() };
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  luis = (await authenticate(world.db, world.tokens.luisSpain))!;
  ws = new Workspace(world.services, ana);
  await ws.saveDataset(DATASET);
  await importTable(world.db, world.files, world.services.pool, ana, {
    table: 'budgets',
    fileName: 'budgets.csv',
    header: ['campaign', 'budget'],
    rows: [
      ['campaign_1', '100'],
      ['campaign_2', '50'],
      ['elsewhere', '5'],
    ],
    commaDecimals: false,
    replace: false,
  });
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('rows of another connection in DuckDB', () => {
  it('keep the types ClickHouse gives: nullable and low-cardinality text, 64-bit integers as text, decimals, times and lists', async () => {
    const files = fileConnector(world.files, { url: `files:${ana.teamId}`, username: '', timeoutMs: 10_000, maxRows: 100, maxConcurrent: 1 });
    const result = await files.query('SELECT * FROM "__base_x" ORDER BY calls', {
      maxRows: 100,
      timeoutMs: 10_000,
      tables: [
        {
          name: '__base_x',
          columns: [
            { name: 'hour_label', type: 'Nullable(String)' },
            { name: 'calls', type: 'UInt64' },
            { name: 'rate', type: 'Float64' },
            { name: 'brand', type: 'LowCardinality(String)' },
            { name: 'amount', type: 'Decimal(18, 2)' },
            { name: 'at', type: "DateTime64(3, 'Europe/Madrid')" },
            { name: 'day', type: 'Date' },
            { name: 'tags', type: 'Array(String)' },
          ],
          rows: [
            ['09:00', '18446744073', 0.25, 'YOIGO', '12.50', '2026-12-05 09:00:00.000', '2026-12-05', ['a', 'b']],
            [null, '7', 1, 'SIMYO', '0', '2026-12-05 10:30:00.123', '2026-12-04', []],
          ],
        },
      ],
    });
    expect(result.columns.map((c) => c.type)).toEqual(['VARCHAR', 'BIGINT', 'DOUBLE', 'VARCHAR', 'DOUBLE', 'TIMESTAMP', 'DATE', 'VARCHAR']);
    expect(result.rows).toEqual([
      [null, 7, 1, 'SIMYO', 0, '2026-12-05 10:30:00.123', '2026-12-04', '[]'],
      ['09:00', 18446744073, 0.25, 'YOIGO', 12.5, '2026-12-05 09:00:00', '2026-12-05', '["a","b"]'],
    ]);
  });
});

describe('a dataset that combines connections', () => {
  it('joins the rows another connection gives with the imported files', async () => {
    const saved = await ws.saveDataset(COMBINED);
    expect(saved).toMatchObject({ status: 'created', connection: 'files', built_on: ['sales_by_campaign'] });
    expect(saved.preview_rows).toEqual([
      ['campaign_1', 10, 100],
      ['campaign_2', 20, 50],
    ]);
    const run = await ws.runDataset({ name: COMBINED.name });
    expect(run.rows).toEqual(saved.preview_rows);
    // The base ran on its own connection, with its own default.
    expect(world.calls.at(-1)).toMatchObject({ password: 'secret-spain', options: { params: { from: '2026-11-01' } } });
  });

  it('passes a parameter it declares to the dataset it combines', async () => {
    await ws.saveDataset({ ...COMBINED, name: 'since', parameters: [{ name: 'from', type: 'date', default: '2026-10-01' }] });
    await ws.runDataset({ name: 'since', params: { from: '2026-01-01' } });
    expect(world.calls.at(-1)!.options.params).toEqual({ from: '2026-01-01' });
  });

  it('reads the other connection as the person may: an area’s own user, and never another’s rows from the cache', async () => {
    await createArea(world.db, { team: 'demo/spain', name: 'Brand A', slug: 'brand-a' });
    await addAreaMember(world.db, { team: 'demo/spain', area: 'brand-a', email: 'luis@demo.com' });
    const replica = (await world.db.query<{ id: string; name: string; kind: string; settings: never; secret: string; databases: string[]; team_id: string; updated_at: string }>(
      "SELECT * FROM connections WHERE name = 'replica' AND team_id = $1",
      [ana.teamId],
    ))[0]!;
    await setAreaAccess(world.db, world.services.pool.box, { teamId: ana.teamId, conn: replica, area: 'brand-a', access: 'own', username: 'reader_a', password: 'secret-brand-a', by: ana.userId });
    const before = world.calls.length;
    await ws.datasetRows(COMBINED.name, {});
    await new Workspace(world.services, luis).datasetRows(COMBINED.name, {});
    // Ana's run was in the cache already (the first test); Luis's ran anew, as his area's user.
    expect(world.calls.slice(before).map((c) => c.password)).toEqual(['secret-brand-a']);
  });

  it('is refused when the other connection gives more rows than it may combine', async () => {
    await world.db.query(`UPDATE connections SET settings = jsonb_set(settings, '{maxRows}', '3') WHERE name = 'replica'`);
    try {
      await expect(new Workspace(world.services, ana).runDataset({ name: 'since', params: { from: '2025-01-01' } })).rejects.toMatchObject({ code: 'dataset.combine_too_many' });
    } finally {
      await world.db.query(`UPDATE connections SET settings = jsonb_set(settings, '{maxRows}', '10000') WHERE name = 'replica'`);
    }
  });

  it('goes on the connection of imported files by itself when its datasets read several connections', async () => {
    await ws.saveDataset({ name: 'budget_rows', connection: 'files', sql: 'SELECT campaign, budget FROM budgets' });
    const saved = await ws.saveDataset({
      name: 'both',
      sql: 'SELECT s.campaign, b.budget FROM {{dataset:sales_by_campaign}} AS s JOIN {{dataset:budget_rows}} AS b USING (campaign)',
    });
    expect(saved).toMatchObject({ connection: 'files', built_on: ['sales_by_campaign', 'budget_rows'] });
    expect(saved.preview_rows).toEqual([
      ['campaign_1', 100],
      ['campaign_2', 50],
    ]);
  });

  it('keeps a history of its runs: the last day, and who ran it, from where, how long and how many rows', async () => {
    await world.db.query(
      `INSERT INTO query_log (team_id, user_id, connection_id, dataset_id, source, sql, row_count, duration_ms, error, created_at)
       SELECT d.team_id, $2, d.connection_id, d.id, 'dashboard', 'SELECT 1', NULL, 40, 'Binder Error: no column budget', now() - interval '2 days'
         FROM datasets d WHERE d.team_id = $1 AND d.name = 'sales_vs_budget'`,
      [ana.teamId, ana.userId],
    );
    const history = await datasetRuns(world.db, ana.teamId, 'sales_vs_budget');
    expect(history.day).toMatchObject({ runs: expect.any(Number), failed: 0 });
    expect(history.day.runs).toBeGreaterThanOrEqual(2);
    expect(history.runs[0]).toMatchObject({ by: expect.any(String), source: expect.stringMatching(/dashboard|run_dataset/), rows: 2, error: null });
    // An older failure is in the list, not in the last day.
    expect(history.runs.at(-1)).toMatchObject({ by: 'Ana', source: 'dashboard', rows: null, error: 'Binder Error: no column budget' });
    await expect(datasetRuns(world.db, ana.teamId, 'nope')).rejects.toMatchObject({ code: 'dataset.not_found' });
  });

  it('is only made on the connection of imported files', async () => {
    await expect(ws.saveDataset({ name: 'nope', connection: 'replica', sql: 'SELECT * FROM {{dataset:budget_rows}}' })).rejects.toMatchObject({
      code: 'dataset.base_connection',
      message: expect.stringContaining('connection of imported files'),
    });
  });
});
