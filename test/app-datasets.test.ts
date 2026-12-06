import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate, type Principal } from '../src/auth.js';
import { classifyTool, createApp } from '../src/apps/apps.js';
import { setDatasetCache } from '../src/catalog.js';
import { Dashboards } from '../src/dashboards/service.js';
import { importTable } from '../src/imports.js';
import { MemoryResults } from '../src/results.js';
import { findAppRefs } from '../src/sql-guard.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, type World } from './helpers.js';
import { startFakeApp, type FakeAppState } from './fake-app.js';

/**
 * Live tiles (MCP-10): a dataset on the connection of imported files reads a
 * tool of one of the team's applications as a table, {{app:crm.find_customer(…)}};
 * only a tool enabled as read, in the version enabled. A dashboard showing it
 * reads it again by itself, and the application is asked at most once every
 * few seconds for the same call.
 *
 * Team demo/spain: Ana (lead), Luis (viewer). The pretend CRM wants X-API-Key: test-key.
 */

let world: World;
let fake: { url: string; state: FakeAppState; close: () => Promise<void> };
let ana: Principal;
let luis: Principal;
let ws: Workspace;
const customerCalls = () => fake.state.calls.filter((c) => c.tool === 'find_customer');

beforeAll(async () => {
  world = await buildWorld();
  world.services = { ...world.services, results: new MemoryResults() };
  fake = await startFakeApp();
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  luis = (await authenticate(world.db, world.tokens.luisSpain))!;
  ws = new Workspace(world.services, ana);
  await createApp(world.db, world.services.pool.box, { teamId: ana.teamId, by: ana.userId, name: 'crm', url: fake.url, header_name: 'X-API-Key', secret: 'test-key', description: 'Customers' });
  for (const [tool, cls] of [
    ['find_customer', 'read'],
    ['customer_contacts', 'sensitive'],
    ['delete_customer', 'action'],
  ] as const) {
    await classifyTool(world.db, { teamId: ana.teamId, app: 'crm', tool, class: cls, by: ana.userId });
  }
  await importTable(world.db, world.files, world.services.pool, ana, {
    table: 'targets',
    fileName: 'targets.csv',
    header: ['customer', 'target'],
    rows: [
      ['Northwind', '1500'],
      ['Contoso', '200'],
    ],
    commaDecimals: false,
    replace: false,
  });
});

afterAll(async () => {
  await fake?.close();
  await world?.files.closeAll();
  await world?.db.close();
});

describe('a reference to an application’s tool', () => {
  it('names the application, the tool and its arguments: values or the dataset’s parameters', () => {
    const sql = `SELECT * FROM {{app:crm.find_customer(name = 'O''Brien', limit = 5, active = true, since = {from:Date})}} JOIN {{ app : crm.list-all.v2 }} USING (id) WHERE x = '{{app:not.this}}' -- {{app:nor.this}}`;
    const refs = findAppRefs(sql);
    expect(refs.map(({ app, tool, args }) => ({ app, tool, args }))).toEqual([
      { app: 'crm', tool: 'find_customer', args: { name: { value: "O'Brien" }, limit: { value: 5 }, active: { value: true }, since: { param: 'from', type: 'Date' } } },
      { app: 'crm', tool: 'list-all.v2', args: {} },
    ]);
    expect(sql.slice(refs[0]!.start, refs[0]!.end)).toMatch(/^\{\{app:crm\.find_customer\(.*\)\}\}$/);
  });

  it('says what is wrong with one it cannot read', () => {
    expect(() => findAppRefs('SELECT * FROM {{app:crm}}')).toThrow(expect.objectContaining({ code: 'dataset.app_ref' }));
    expect(() => findAppRefs("SELECT * FROM {{app:crm.find(name 'x')}}")).toThrow(expect.objectContaining({ code: 'dataset.app_ref' }));
    expect(() => findAppRefs('SELECT * FROM {{app:crm.find(name = x)}}')).toThrow(expect.objectContaining({ code: 'dataset.app_ref' }));
    expect(() => findAppRefs("SELECT * FROM {{app:crm.find(a = 1, a = 2)}}")).toThrow(expect.objectContaining({ code: 'dataset.app_ref' }));
    expect(() => findAppRefs('SELECT * FROM {{app:crm.find')).toThrow(expect.objectContaining({ code: 'dataset.app_ref_open' }));
  });
});

describe('a dataset that reads an application', () => {
  it('turns the tool’s records into rows, on the connection of imported files by itself', async () => {
    const saved = await ws.saveDataset({ name: 'customers_live', sql: "SELECT name, plan, mrr FROM {{app:crm.find_customer(name = 'o')}} ORDER BY mrr DESC" });
    expect(saved).toMatchObject({ status: 'created', connection: 'files' });
    expect(saved.columns.map((c) => c.name)).toEqual(['name', 'plan', 'mrr']);
    expect(saved.preview_rows).toEqual([
      ['Northwind', 'Pro', 1200],
      ['Contoso', 'Basic', 300],
    ]);
    // Stored as written: the tool is called each time.
    const [row] = await world.db.query<{ sql: string }>("SELECT sql FROM datasets WHERE name = 'customers_live'");
    expect(row!.sql).toContain("{{app:crm.find_customer(name = 'o')}}");
  });

  it('passes the dataset’s parameters to the tool, and joins its rows with imported files', async () => {
    await ws.saveDataset({
      name: 'customers_vs_target',
      parameters: [{ name: 'q', type: 'string', default: 'o', description: 'Part of the name' }],
      sql: 'SELECT c.name, c.mrr, t.target, c.mrr >= t.target AS on_target FROM {{app:crm.find_customer(name = {q:String})}} AS c JOIN targets AS t ON t.customer = c.name ORDER BY c.name',
    });
    const all = await ws.datasetRows('customers_vs_target', {});
    expect(all.rows).toEqual([
      ['Contoso', 300, 200, true],
      ['Northwind', 1200, 1500, false],
    ]);
    const one = await ws.datasetRows('customers_vs_target', { q: 'north' });
    expect(one.rows).toEqual([['Northwind', 1200, 1500, false]]);
    expect(customerCalls().at(-1)!.args).toEqual({ name: 'north' });
  });

  it('only reads a tool enabled as read: never a sensitive one, an action, or one the team does not have', async () => {
    const nope = (sql: string) => ws.saveDataset({ name: 'nope', sql });
    await expect(nope('SELECT * FROM {{app:crm.customer_contacts(id = \'C-1\')}}')).rejects.toMatchObject({ code: 'dataset.app_not_read' });
    await expect(nope("SELECT * FROM {{app:crm.delete_customer(id = 'C-1')}}")).rejects.toMatchObject({ code: 'dataset.app_not_read' });
    await expect(nope('SELECT * FROM {{app:crm.open_tickets}}')).rejects.toMatchObject({ code: 'dataset.app_not_read' });
    await expect(nope('SELECT * FROM {{app:billing.invoices}}')).rejects.toMatchObject({ code: 'dataset.app_missing' });
    await expect(ws.saveDataset({ name: 'nope', connection: 'replica', sql: "SELECT * FROM {{app:crm.find_customer(name = 'o')}}" })).rejects.toMatchObject({ code: 'dataset.app_connection' });
    await expect(nope('SELECT * FROM {{app:crm.find_customer(name = {who:String})}}')).rejects.toMatchObject({ code: 'dataset.app_param' });
    await expect(new Workspace(world.services, luis).saveDataset({ name: 'nope', sql: "SELECT * FROM {{app:crm.find_customer(name = 'o')}}" })).rejects.toThrow(/viewer/);
  });

  it('asks the application once for the same call within a few seconds, and logs it as a dashboard’s', async () => {
    const before = customerCalls().length;
    await ws.datasetRows('customers_live', {}, undefined, { fresh: true });
    await ws.datasetRows('customers_live', {}, undefined, { fresh: true });
    await new Workspace(world.services, luis).datasetRows('customers_live', {}, undefined, { fresh: true });
    expect(customerCalls().length - before).toBeLessThanOrEqual(1);
    const [call] = await world.db.query<{ source: string; conversation_id: string | null; outcome: string; args: unknown }>(
      "SELECT source, conversation_id, outcome, args FROM app_calls WHERE tool = 'find_customer' AND args->>'name' = 'o' ORDER BY id DESC LIMIT 1",
    );
    expect(call).toEqual({ source: 'dataset', conversation_id: null, outcome: 'ok', args: { name: 'o' } });
  });

  it('keeps its rows 30 seconds by default, or what a lead chooses; a dashboard showing it reads it again by itself', async () => {
    expect((await ws.datasetRows('customers_live', {})).keepSeconds).toBe(30);
    await setDatasetCache(world.db, ana.teamId, 'customers_live', 10);
    expect((await ws.datasetRows('customers_live', {})).keepSeconds).toBe(10);
    const boards = new Dashboards(world.services, ana);
    await boards.save({
      name: 'live',
      doc: {
        title: 'Customers now',
        data: { customers: { dataset: 'customers_live', params: {} } },
        html: '<section data-block="Now" data-width="full"><pt-kpi label="Revenue" data="customers" value="mrr" aggregate="sum" format="num"></pt-kpi></section>',
      },
      source: 'mcp',
    });
    const live = await boards.data('live', 'draft', {});
    expect(live.data['customers']).toMatchObject({ rows: [['Northwind', 'Pro', 1200], ['Contoso', 'Basic', 300]] });
    expect(live.refresh_seconds).toBe(10);
    // A page on data kept five minutes does not.
    await boards.save({
      name: 'slow',
      doc: {
        title: 'Targets',
        data: { t: { dataset: 'customers_vs_target', params: {} } },
        html: '<section data-block="T" data-width="full"><pt-kpi label="Target" data="t" value="target" aggregate="sum" format="num"></pt-kpi></section>',
      },
      source: 'mcp',
    });
    await setDatasetCache(world.db, ana.teamId, 'customers_vs_target', 300);
    expect((await boards.data('slow', 'draft', {})).refresh_seconds).toBeNull();
  });

  it('stops reading a tool the application describes differently, until a lead approves it again', async () => {
    fake.state.changed = true;
    try {
      await expect(ws.datasetRows('customers_vs_target', { q: 'con' }, undefined, { fresh: true })).rejects.toMatchObject({ code: 'dataset.app_changed' });
      // Known as changed now: refused before the application is asked.
      await expect(ws.datasetRows('customers_vs_target', { q: 'nor' }, undefined, { fresh: true })).rejects.toMatchObject({ code: 'dataset.app_changed' });
      // The lead approves the new version.
      await classifyTool(world.db, { teamId: ana.teamId, app: 'crm', tool: 'find_customer', class: 'read', by: ana.userId });
      expect((await ws.datasetRows('customers_vs_target', { q: 'nor' }, undefined, { fresh: true })).rows).toHaveLength(1);
    } finally {
      fake.state.changed = false;
    }
  });

  it('is offered to the assistant: get_workspace lists the tools a dataset may read', async () => {
    const info = await ws.info();
    expect(info.applications).toEqual([{ name: 'crm', description: 'Customers', read_tools: [{ name: 'find_customer', description: expect.stringContaining('Customers whose name') }] }]);
  });
});
