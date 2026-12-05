import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addAreaMember, createArea, createConnection } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * Who reads what, by area: the members of an area query a connection as a
 * database user of their own, whose privileges and row policies the database
 * enforces, or not at all. The platform only chooses the credential, and keeps
 * the rows each credential reads apart.
 *
 * Team demo/spain: Ana (lead, no area), Luis (viewer, in "brand-a").
 * The fake database knows who asks by the password it was opened with.
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
let ana: Principal;
let luis: Principal;
let cookie = '';

const req = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: { host: 'localhost', ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin: ORIGIN } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0]!;
  return { status: res.status, json: (await res.json().catch(() => undefined)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const ACCESS = '/api/admin/teams/demo/spain/connections/replica/access/brand-a';
/** The password the last query was run with: whose credential it was. */
const lastPassword = () => world.calls.at(-1)!.password;

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  luis = (await authenticate(world.db, world.tokens.luisSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  await new Dashboards(world.services, ana).publish('sales', 'team', 1);
  await createArea(world.db, { team: 'demo/spain', name: 'Brand A', slug: 'brand-a' });
  await createArea(world.db, { team: 'demo/spain', name: 'Brand B', slug: 'brand-b' });
  await addAreaMember(world.db, { team: 'demo/spain', area: 'brand-a', email: 'luis@demo.com' });
  await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD });
  await req('POST', '/api/me/team', { team: 'demo/spain' });
});

afterAll(async () => {
  await world?.files.closeAll();
  await world?.db.close();
});

describe('an area with a database user of its own', () => {
  it('is set by a lead once the user connects, and says which of the team’s databases it does not reach', async () => {
    expect((await req('PUT', ACCESS, { access: 'own', username: 'reader_a' })).json.code).toBe('connection.access_credential');
    const set = await req('PUT', ACCESS, { access: 'own', username: 'reader_a', password: 'secret-brand-a' });
    // The fake database shows this user other databases than the team's.
    expect(set.json).toEqual({ access: 'own', missing: ['sales_es'] });
    const view = (await req('GET', '/api/admin/teams/demo/spain')).json;
    expect(view.connections.find((c: { name: string }) => c.name === 'replica').access).toEqual([{ area: 'brand-a', area_name: 'Brand A', access: 'own', username: 'reader_a' }]);
    // The activity log keeps who set it, never the password.
    const [logged] = await world.db.query<{ details: unknown }>("SELECT details FROM audit_log WHERE action = 'connection.access'");
    expect(JSON.stringify(logged!.details)).not.toContain('secret-brand-a');
  });

  it('is what its members query with, everywhere; the others keep the team’s', async () => {
    await new Workspace(world.services, luis).runDataset({ name: DATASET.name });
    expect(lastPassword()).toBe('secret-brand-a');
    await new Workspace(world.services, luis).describeTable({ table: 'orders', sample_rows: 1 });
    expect(world.calls.length).toBeGreaterThan(0);
    await new Workspace(world.services, ana).runDataset({ name: DATASET.name });
    expect(lastPassword()).toBe('secret-spain');
  });

  it('never gets the rows another credential read from the cache, nor gives its own', async () => {
    const before = world.calls.length;
    await new Dashboards(world.services, ana).data('sales', 'published', {});
    await new Dashboards(world.services, ana).data('sales', 'published', {});
    expect(world.calls.length).toBe(before + 1);
    await new Dashboards(world.services, luis).data('sales', 'published', {});
    expect(world.calls.length).toBe(before + 2);
    expect(lastPassword()).toBe('secret-brand-a');
  });

  it('takes a new password at once', async () => {
    await req('PUT', ACCESS, { access: 'own', username: 'reader_a', password: 'secret-brand-a-2' });
    await new Workspace(world.services, luis).runDataset({ name: DATASET.name });
    expect(lastPassword()).toBe('secret-brand-a-2');
  });
});

describe('an area with no access', () => {
  it('cannot query the connection, nor is offered it; that wins over another area', async () => {
    await createConnection(world.db, world.services.pool.box, {
      kind: 'clickhouse',
      url: 'http://ch2.local:8123',
      team: 'demo/spain',
      name: 'archive',
      username: 'reader_es',
      password: 'secret-spain',
      databases: ['sales_es'],
    });
    await addAreaMember(world.db, { team: 'demo/spain', area: 'brand-b', email: 'luis@demo.com' });
    expect((await req('PUT', '/api/admin/teams/demo/spain/connections/archive/access/brand-b', { access: 'none' })).json).toEqual({ access: 'none', missing: [] });
    const ws = new Workspace(world.services, luis);
    await expect(ws.runQuery({ connection: 'archive', sql: 'SELECT 1 AS n' })).rejects.toMatchObject({ code: 'connection.no_access' });
    expect((await ws.info()).connections.map((c) => c.name)).toEqual(['replica']);
    // Its own user in another area does not open it.
    await req('PUT', '/api/admin/teams/demo/spain/connections/archive/access/brand-a', { access: 'own', username: 'reader_a', password: 'secret-brand-a' });
    await expect(ws.runQuery({ connection: 'archive', sql: 'SELECT 1 AS n' })).rejects.toMatchObject({ code: 'connection.no_access' });
  });

  it('is refused for two areas with users of their own, rather than one chosen', async () => {
    await req('PUT', '/api/admin/teams/demo/spain/connections/replica/access/brand-b', { access: 'own', username: 'reader_b', password: 'secret-brand-b' });
    await expect(new Workspace(world.services, luis).runDataset({ name: DATASET.name })).rejects.toMatchObject({ code: 'connection.access_conflict' });
    // Back to one: the area left queries with the team's credential again.
    expect((await req('DELETE', '/api/admin/teams/demo/spain/connections/replica/access/brand-b')).json).toEqual({ ok: true });
    await new Workspace(world.services, luis).runDataset({ name: DATASET.name });
    expect(lastPassword()).toBe('secret-brand-a-2');
  });

  it('is the only choice for imported files, which have no database users', async () => {
    await world.db.query("UPDATE connections SET kind = 'files' WHERE name = 'archive'");
    expect((await req('PUT', '/api/admin/teams/demo/spain/connections/archive/access/brand-a', { access: 'own', username: 'x', password: 'y' })).json.code).toBe('connection.files_access');
  });
});
