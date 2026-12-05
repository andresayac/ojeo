import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { openToolBox } from '../src/ai/agent.js';
import { datasetsOf } from '../src/catalog.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** Certified datasets: a team lead checks a dataset's rules, and the assistant prefers it. */

describe('certified datasets', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let ana = '';
  const req = async (method: string, path: string, body: unknown, cookie: string) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(cookie ? { cookie } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: res.status, json, cookie: set ? set.split(';')[0]! : cookie };
  };
  const signIn = async (email: string) => {
    const cookie = (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
    await req('POST', '/api/me/team', { team: 'demo/spain' }, cookie);
    return cookie;
  };
  const OTHER = { ...DATASET, name: 'all_orders', description: 'Every order.', sql: 'SELECT count() AS n FROM orders WHERE day >= {from:Date}' };

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, who).saveDataset(DATASET);
    await new Workspace(world.services, who).saveDataset(OTHER);
    await new Dashboards(world.services, who).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
    ana = await signIn('ana@demo.com');
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it('finds the datasets a dashboard reads', () => {
    const doc = { data: { a: { dataset: 'x' }, b: { dataset: 'y' } }, drill: { d: { dataset: 'z', inputs: [] } } };
    expect([...datasetsOf(doc)].sort()).toEqual(['x', 'y', 'z']);
  });

  it('shows leads every dataset, where it is used and its query', async () => {
    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(team.json.datasets.map((d: { name: string }) => d.name)).toEqual(['all_orders', 'sales_by_campaign']);
    const sales = team.json.datasets.find((d: { name: string }) => d.name === 'sales_by_campaign');
    expect(sales).toMatchObject({ connection: 'replica', parameters: 1, certified: false, used_by: [{ name: 'sales', title: 'Sales' }], updated_by: 'Ana' });
    const one = await req('GET', '/api/admin/teams/demo/spain/datasets/sales_by_campaign', undefined, ana);
    expect(one.json.sql).toBe(DATASET.sql);
    expect((await req('GET', '/api/admin/teams/demo/spain/datasets/nope', undefined, ana)).status).toBe(404);
  });

  it('lets a lead certify, and the assistant sees certified datasets first', async () => {
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/sales_by_campaign/certified', undefined, ana)).status).toBe(200);
    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(team.json.datasets[0]).toMatchObject({ name: 'sales_by_campaign', certified: true, certified_by: 'Ana' });

    const luis = (await authenticate(world.db, world.tokens.luisSpain))!;
    const box = await openToolBox(world.services, luis);
    try {
      const list = JSON.parse((await box.call('list_datasets', {})).text);
      expect(list.datasets.map((d: { name: string; certified: boolean }) => [d.name, d.certified])).toEqual([
        ['sales_by_campaign', true],
        ['all_orders', false],
      ]);
      // Who certified it comes with the dataset in full.
      expect(JSON.parse((await box.call('list_datasets', { name: 'sales_by_campaign' })).text).datasets[0].certified_by).toBe('Ana');
      const ws = JSON.parse((await box.call('get_workspace', {})).text);
      expect(ws.datasets[0]).toMatchObject({ name: 'sales_by_campaign', certified: true });
    } finally {
      await box.close();
    }
    const source = await req('GET', '/api/dashboards/sales/sources/sales?version=draft', undefined, ana);
    expect(source.json).toMatchObject({ certified: true, certified_by: 'Ana' });
  });

  it('keeps the certification when the query stays the same, and removes it when the query changes', async () => {
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    const ws = new Workspace(world.services, who);
    const same = await ws.saveDataset({ ...DATASET, description: 'Sales per campaign since a date, by day of order.' });
    expect(same).toMatchObject({ status: 'updated', certified: true });
    expect(same).not.toHaveProperty('note');
    const changed = await ws.saveDataset({ ...DATASET, sql: `${DATASET.sql} ORDER BY sales DESC` });
    expect(changed).toMatchObject({ status: 'updated', certified: false });
    expect((changed as { note?: string }).note).toMatch(/removed the certification/);
    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(team.json.datasets.every((d: { certified: boolean }) => !d.certified)).toBe(true);
  });

  it("shows how each connection has been doing, from the platform's queries", async () => {
    const before = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(before.json.connections[0].health).toMatchObject({ status: 'ok', errors_24h: 0 });
    expect(before.json.connections[0].health.queries_24h).toBeGreaterThan(0);
    expect(before.json.connections[0].health.median_ms_24h).toEqual(expect.any(Number));
    const conn = (await world.db.query<{ id: string; team_id: string }>("SELECT c.id, c.team_id FROM connections c JOIN teams t ON t.id = c.team_id WHERE t.slug = 'spain'"))[0]!;
    await world.db.query(
      "INSERT INTO query_log (team_id, connection_id, source, sql, duration_ms, error, created_at) VALUES ($1, $2, 'run_query', 'SELECT 1', 30000, 'Timeout: the database did not answer', now() + interval '1 second')",
      [conn.team_id, conn.id],
    );
    const after = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(after.json.connections[0].health).toMatchObject({ status: 'failing', errors_24h: 1, last_error: 'Timeout: the database did not answer' });
    const colombia = (await world.db.query<{ n: number }>("SELECT count(*)::int AS n FROM query_log q JOIN teams t ON t.id = q.team_id WHERE t.slug = 'colombia'"))[0]!;
    expect(colombia.n).toBe(0);
  });

  it('only lets the team leads certify', async () => {
    const luis = await signIn('luis@demo.com');
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/all_orders/certified', undefined, luis)).status).toBe(404);
    const eva = await signIn('eva@demo.com');
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/all_orders/certified', undefined, eva)).status).toBe(404);
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/nope/certified', undefined, ana)).status).toBe(404);
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/all_orders/certified', undefined, ana)).status).toBe(200);
    expect((await req('DELETE', '/api/admin/teams/demo/spain/datasets/all_orders/certified', undefined, ana)).status).toBe(200);
    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(team.json.datasets.find((d: { name: string }) => d.name === 'all_orders')).toMatchObject({ certified: false, certified_by: null });
  });
});
