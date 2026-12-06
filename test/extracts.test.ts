import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { removeMember, setMember } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { createExtract, listExtracts, runDueExtracts, runExtract, updateExtract, type ExtractServices } from '../src/extracts.js';
import { importTable } from '../src/imports.js';
import { MemoryResults } from '../src/results.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, type World } from './helpers.js';

/**
 * Scheduled extracts (FUE-13): a dataset's rows saved on a schedule into a
 * table of imported files, as the lead who set it may read them: appended
 * with the time of each run (a history, kept some days) or replacing the
 * table (a copy).
 *
 * Team demo/spain: Ana (lead), Luis (viewer). The fake ClickHouse ("replica")
 * answers every query with campaign_0 … campaign_6.
 */

const ORIGIN = 'http://localhost';
let world: World;
let services: ExtractServices;
let ana: Principal;
let ws: Workspace;

const rowsOf = async (table: string) =>
  (await ws.runQuery({ connection: 'files', sql: `SELECT count(*) AS n, count(DISTINCT extracted_at) AS runs FROM ${table}` })).rows[0] as [number, number];

beforeAll(async () => {
  world = await buildWorld();
  world.services = { ...world.services, results: new MemoryResults() };
  services = { ...world.services, files: world.files };
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  ws = new Workspace(world.services, ana);
  await ws.saveDataset(DATASET);
  await importTable(world.db, world.files, world.services.pool, ana, {
    table: 'budgets',
    fileName: 'budgets.csv',
    header: ['campaign', 'budget'],
    rows: [
      ['campaign_1', '100'],
      ['campaign_2', '50'],
    ],
    commaDecimals: false,
    replace: false,
  });
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('an extract that adds its rows', () => {
  let id = '';

  it('saves the dataset’s rows with the time of the run into a new table of imported files', async () => {
    const made = await createExtract(world.db, ana, { dataset: 'sales_by_campaign', table: 'sales_history', mode: 'append', every_minutes: 15, keep_days: 7 });
    id = made.id;
    expect(made).toMatchObject({ dataset: 'sales_by_campaign', table: 'sales_history', mode: 'append', every_minutes: 15, keep_days: 7, created_by: 'Ana', last_status: null });
    const ran = await runExtract(services, id, ana.teamId);
    expect(ran).toMatchObject({ last_status: 'ok', last_rows: 7, last_error: null });
    expect(await rowsOf('sales_history')).toEqual([7, 1]);
    const [listed] = await world.db.query<{ file_name: string; rows: number; columns: { name: string }[] }>("SELECT file_name, rows, columns FROM file_tables WHERE name = 'sales_history'");
    expect(listed).toMatchObject({ file_name: 'sales_by_campaign (extract)', rows: 7 });
    expect(listed!.columns.map((c) => c.name)).toEqual(['campaign', 'sales', 'extracted_at']);
    // It ran fresh, as Ana may read the replica.
    expect(world.calls.at(-1)).toMatchObject({ password: 'secret-spain' });
  });

  it('adds each run, and drops the rows older than it keeps', async () => {
    await runExtract(services, id, ana.teamId);
    expect(await rowsOf('sales_history')).toEqual([14, 2]);
    // The first run, ten days ago.
    await world.files.use(ana.teamId, (conn) => conn.run(`UPDATE sales_history SET extracted_at = extracted_at - INTERVAL 10 DAY WHERE extracted_at = (SELECT min(extracted_at) FROM sales_history)`));
    await runExtract(services, id, ana.teamId);
    expect(await rowsOf('sales_history')).toEqual([14, 2]);
  });

  it('is read like any imported table', async () => {
    await ws.saveDataset({ name: 'sales_over_time', connection: 'files', sql: 'SELECT extracted_at, sum(sales) AS sales FROM sales_history GROUP BY extracted_at ORDER BY extracted_at' });
    expect((await ws.runDataset({ name: 'sales_over_time' })).rows).toHaveLength(2);
  });

  it('is refused, and says so, when the dataset’s columns change', async () => {
    await ws.saveDataset({ name: 'budget_rows', connection: 'files', sql: 'SELECT campaign, budget FROM budgets' });
    const budgets = await createExtract(world.db, ana, { dataset: 'budget_rows', table: 'budget_history', mode: 'append', every_minutes: 60, keep_days: 30 });
    expect((await runExtract(services, budgets.id, ana.teamId)).last_status).toBe('ok');
    await ws.saveDataset({ name: 'budget_rows', connection: 'files', sql: 'SELECT campaign FROM budgets' });
    const failed = await runExtract(services, budgets.id, ana.teamId);
    expect(failed).toMatchObject({ last_status: 'failed', last_error: expect.stringContaining('columns of "budget_rows" changed') });
    // What it had stays.
    expect((await ws.runQuery({ connection: 'files', sql: 'SELECT count(*) FROM budget_history' })).rows[0]).toEqual([2]);
  });
});

describe('an extract that replaces its table', () => {
  it('keeps only the last run: a copy of the dataset', async () => {
    const copy = await createExtract(world.db, ana, { dataset: 'sales_by_campaign', table: 'sales_copy', mode: 'replace', every_minutes: 1440 });
    expect(copy.keep_days).toBeNull();
    await runExtract(services, copy.id, ana.teamId);
    await runExtract(services, copy.id, ana.teamId);
    expect(await rowsOf('sales_copy')).toEqual([7, 1]);
  });
});

describe('running on schedule', () => {
  it('runs the extracts whose time came, once each, and not paused ones', async () => {
    const extracts = await listExtracts(world.db, ana.teamId);
    const history = extracts.find((e) => e.table === 'sales_history')!;
    const copy = extracts.find((e) => e.table === 'sales_copy')!;
    await world.db.query("UPDATE dataset_extracts SET next_run_at = now() - interval '1 minute', paused = false WHERE team_id = $1", [ana.teamId]);
    await updateExtract(world.db, ana.teamId, copy.id, { paused: true });
    const before = (await rowsOf('sales_history'))[1];
    const ran = await runDueExtracts(services);
    expect(ran).toBe(2);
    expect((await rowsOf('sales_history'))[1]).toBe(before + 1);
    // Claimed: its next run is in 15 minutes, so a second look runs nothing.
    expect(await runDueExtracts(services)).toBe(0);
    const after = (await listExtracts(world.db, ana.teamId)).find((e) => e.id === history.id)!;
    expect(new Date(after.next_run_at!).getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
  });

  it('pauses one whose author left the team', async () => {
    await setMember(world.db, { team: 'demo/spain', email: 'luis@demo.com', role: 'lead' });
    const luis = (await authenticate(world.db, world.tokens.luisSpain))!;
    const his = await createExtract(world.db, luis, { dataset: 'sales_by_campaign', table: 'luis_copy', mode: 'replace', every_minutes: 60 });
    await removeMember(world.db, { team: 'demo/spain', email: 'luis@demo.com' });
    const ran = await runExtract(services, his.id, ana.teamId);
    expect(ran).toMatchObject({ last_status: 'failed', paused: true, last_error: expect.stringContaining('no longer in the team') });
  });
});

describe('setting one up', () => {
  it('checks the dataset, the table, how often and how long', async () => {
    const make = (over: Record<string, unknown>) => createExtract(world.db, ana, { dataset: 'sales_by_campaign', table: 'x_table', mode: 'append', every_minutes: 15, keep_days: 7, ...over });
    await expect(make({ dataset: 'nope' })).rejects.toMatchObject({ code: 'dataset.not_found' });
    await expect(make({ table: 'Bad Name' })).rejects.toMatchObject({ code: 'import.table_name' });
    await expect(make({ table: 'budgets' })).rejects.toMatchObject({ code: 'import.table_exists' });
    await expect(make({ mode: 'sometimes' })).rejects.toMatchObject({ code: 'extract.bad_mode' });
    await expect(make({ every_minutes: 5 })).rejects.toMatchObject({ code: 'extract.bad_every' });
    await expect(make({ keep_days: 3650 })).rejects.toMatchObject({ code: 'extract.bad_keep' });
  });

  it('is for team leads, in Administration, and recorded', async () => {
    const app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    const session = async (email: string) => {
      const res = await app.request(`${ORIGIN}/api/auth/login`, { method: 'POST', headers: { host: 'localhost', origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) });
      return res.headers.get('set-cookie')!.split(';')[0]!;
    };
    const call = (cookie: string, method: string, path: string, body?: unknown) =>
      app.request(`${ORIGIN}${path}`, {
        method,
        headers: { host: 'localhost', cookie, ...(method !== 'GET' ? { origin: ORIGIN } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    await setMember(world.db, { team: 'demo/spain', email: 'luis@demo.com', role: 'viewer' });
    const luis = await session('luis@demo.com');
    expect((await call(luis, 'GET', '/api/admin/teams/demo/spain/extracts')).status).toBe(404);
    const anaCookie = await session('ana@demo.com');
    const made = await call(anaCookie, 'POST', '/api/admin/teams/demo/spain/extracts', { dataset: 'sales_by_campaign', table: 'sales_daily', mode: 'append', every_minutes: 1440, keep_days: 365 });
    const extract = ((await made.json()) as { extract: { id: string } }).extract;
    const ran = (await (await call(anaCookie, 'POST', `/api/admin/teams/demo/spain/extracts/${extract.id}/run`)).json()) as { extract: { last_status: string } };
    expect(ran.extract.last_status).toBe('ok');
    expect((await call(anaCookie, 'DELETE', `/api/admin/teams/demo/spain/extracts/${extract.id}?table=drop`)).status).toBe(200);
    expect((await world.db.query("SELECT 1 FROM file_tables WHERE name = 'sales_daily'")).length).toBe(0);
    const actions = (await world.db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'extract.%' ORDER BY id")).map((r) => r.action);
    expect(actions).toEqual(['extract.create', 'extract.run', 'extract.delete']);
  });
});
