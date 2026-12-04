import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** Keeping the list tidy: archive, restore, delete, duplicate and move dashboards; delete and rename unused datasets. */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;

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
const signIn = async (email: string, team = 'demo/spain') => {
  const cookie = (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
  await req('POST', '/api/me/team', { team }, cookie);
  return cookie;
};
const names = (r: { json: { dashboards: { name: string }[] } }) => r.json.dashboards.map((d) => d.name);

let ana = '';
let luis = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, who).saveDataset(DATASET);
  const boards = new Dashboards(world.services, who);
  await boards.save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  await boards.publish('sales', 'team', 1);
  ana = await signIn('ana@demo.com');
  luis = await signIn('luis@demo.com');
});

afterAll(async () => {
  await world?.db.close();
});

describe('duplicating a dashboard', () => {
  it('gives anyone who can see it a private copy of their own', async () => {
    // Luis is a viewer: he copies the published version.
    const copy = await req('POST', '/api/dashboards/sales/duplicate', { copy_label: 'copia' }, luis);
    expect(copy).toMatchObject({ status: 200, json: { name: 'sales-copy', title: 'Sales (copia)', from: 'sales', version: 1 } });
    const mine = await req('GET', '/api/dashboards?scope=mine', undefined, luis);
    expect(mine.json.dashboards).toEqual([expect.objectContaining({ name: 'sales-copy', mine: true, visibility: 'private', published: false })]);
    // Ana does not see Luis's private copy.
    expect((await req('GET', '/api/dashboards/sales-copy', undefined, ana)).status).toBe(404);
    expect((await req('POST', '/api/dashboards/sales/duplicate', {}, luis)).json.name).toBe('sales-copy-2');
    expect(await req('POST', '/api/dashboards/sales/duplicate', { name: 'sales' }, luis)).toMatchObject({ status: 400, json: { code: 'dashboard.name_taken' } });
  });
});

describe('moving a dashboard between areas', () => {
  it('files it under an area of the team, or under none', async () => {
    expect((await req('POST', '/api/admin/teams/demo/spain/areas', { name: 'Finance' }, ana)).status).toBe(200);
    const areas = await req('GET', '/api/areas', undefined, luis);
    expect(areas.json.areas).toEqual([{ id: 'finance', name: 'Finance' }]);
    expect((await req('PUT', '/api/dashboards/sales/area', { area: 'finance' }, ana)).status).toBe(200);
    expect((await req('GET', '/api/dashboards/sales', undefined, luis)).json.area).toEqual({ id: 'finance', name: 'Finance' });
    // A viewer cannot move a team dashboard; an area that does not exist is refused.
    expect((await req('PUT', '/api/dashboards/sales/area', { area: null }, luis)).status).toBe(403);
    expect((await req('PUT', '/api/dashboards/sales/area', { area: 'nope' }, ana)).status).toBe(400);
    expect((await req('PUT', '/api/dashboards/sales/area', { area: null }, ana)).status).toBe(200);
    expect((await req('GET', '/api/dashboards/sales', undefined, ana)).json.area).toBeNull();
  });
});

describe('archiving and deleting a dashboard', () => {
  it('takes it out of every list, and keeps it from changing until it is restored', async () => {
    expect((await req('POST', '/api/dashboards/sales/archive', undefined, luis)).status).toBe(403);
    const archived = await req('POST', '/api/dashboards/sales/archive', undefined, ana);
    expect(archived).toMatchObject({ status: 200, json: { name: 'sales' } });
    expect(names(await req('GET', '/api/dashboards', undefined, ana))).not.toContain('sales');
    expect(names(await req('GET', '/api/dashboards?scope=team', undefined, luis))).not.toContain('sales');
    const list = await req('GET', '/api/dashboards?scope=archived', undefined, ana);
    expect(list.json.dashboards).toEqual([expect.objectContaining({ name: 'sales', archived: true, archived_by: 'Ana', can_delete: true })]);
    // A viewer no longer sees it at all; its editors still can, to restore it.
    expect((await req('GET', '/api/dashboards/sales', undefined, luis)).status).toBe(404);
    expect((await req('GET', '/api/dashboards/sales?version=draft', undefined, ana)).json.archived).toBe(true);

    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    const boards = new Dashboards(world.services, who);
    await expect(boards.save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' })).rejects.toThrow(/is archived/);
    expect(await req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 1 }, ana)).toMatchObject({ status: 400, json: { code: 'dashboard.archived' } });
    expect((await boards.list()).dashboards.map((d) => d.name)).not.toContain('sales');

    expect((await req('POST', '/api/dashboards/sales/restore', undefined, ana)).status).toBe(200);
    expect(names(await req('GET', '/api/dashboards?scope=team', undefined, luis))).toContain('sales');
  });

  it('deletes only an archived dashboard, and only for its owner or a team lead', async () => {
    expect(await req('DELETE', '/api/dashboards/sales', undefined, ana)).toMatchObject({ status: 400, json: { code: 'dashboard.not_archived' } });
    // Luis becomes an editor: he can archive a team dashboard, but not delete one he does not own.
    expect((await req('PATCH', '/api/admin/teams/demo/spain/members/luis@demo.com', { role: 'editor' }, ana)).status).toBe(200);
    expect((await req('POST', '/api/dashboards/sales/archive', undefined, luis)).status).toBe(200);
    expect((await req('GET', '/api/dashboards?scope=archived', undefined, luis)).json.dashboards[0]).toMatchObject({ name: 'sales', can_delete: false });
    expect(await req('DELETE', '/api/dashboards/sales', undefined, luis)).toMatchObject({ status: 403, json: { code: 'dashboard.cannot_delete' } });
    expect((await req('DELETE', '/api/dashboards/sales', undefined, ana)).status).toBe(200);
    expect((await req('GET', '/api/dashboards/sales?version=draft', undefined, ana)).status).toBe(404);
    const versions = await world.db.query('SELECT 1 FROM dashboard_versions v JOIN dashboards d ON d.id = v.dashboard_id WHERE d.slug = $1', ['sales']);
    expect(versions).toEqual([]);
    // Its name is free again.
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    expect((await new Dashboards(world.services, who).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' })).version).toBe(1);

    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    const actions = log.json.entries.map((e: { action: string; target: string }) => `${e.action} ${e.target}`);
    for (const a of ['dashboard.delete sales', 'dashboard.archive sales', 'dashboard.restore sales', 'dashboard.move sales', 'dashboard.duplicate sales-copy']) {
      expect(actions).toContain(a);
    }
  });
});

describe('datasets no dashboard uses', () => {
  it('can be renamed or deleted by a team lead; a dataset in use cannot', async () => {
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, who).saveDataset({ ...DATASET, name: 'old_query' });
    // Run it once, so the query log has a row that points at it.
    await new Workspace(world.services, who).runDataset({ name: 'old_query' });

    expect(await req('DELETE', '/api/admin/teams/demo/spain/datasets/sales_by_campaign', undefined, ana)).toMatchObject({
      status: 400,
      json: { code: 'dataset.in_use' },
    });
    expect(await req('PATCH', '/api/admin/teams/demo/spain/datasets/old_query', { name: 'Bad Name' }, ana)).toMatchObject({
      status: 400,
      json: { code: 'dataset.invalid_name' },
    });
    expect(await req('PATCH', '/api/admin/teams/demo/spain/datasets/old_query', { name: 'sales_by_campaign' }, ana)).toMatchObject({
      status: 400,
      json: { code: 'dataset.name_taken' },
    });
    expect((await req('PATCH', '/api/admin/teams/demo/spain/datasets/old_query', { name: 'spare_query' }, ana)).status).toBe(200);
    // Only leads manage datasets here.
    expect((await req('DELETE', '/api/admin/teams/demo/spain/datasets/spare_query', undefined, luis)).status).toBe(404);
    expect((await req('DELETE', '/api/admin/teams/demo/spain/datasets/spare_query', undefined, ana)).status).toBe(200);
    expect((await req('DELETE', '/api/admin/teams/demo/spain/datasets/spare_query', undefined, ana)).status).toBe(404);
    const left = await world.db.query<{ n: number }>('SELECT count(*)::int AS n FROM query_log WHERE dataset_id IS NULL');
    expect(left[0]!.n).toBeGreaterThan(0);
    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    expect(log.json.entries.slice(0, 2).map((e: { action: string; target: string }) => `${e.action} ${e.target}`)).toEqual([
      'dataset.delete spare_query',
      'dataset.rename old_query',
    ]);
  });
});
