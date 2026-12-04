import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { addOrganizationAdmin } from '../src/access.js';
import { adminAction, redact } from '../src/audit.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** The audit log: who changed what, and what was asked of the AI. */

describe('reading administration requests', () => {
  it('names the action, the organization, the team and the target', () => {
    expect(adminAction('PATCH', '/api/admin/teams/demo/spain/members/luis%40demo.com')).toEqual({
      action: 'member.role',
      org: 'demo',
      team: 'spain',
      target: 'luis@demo.com',
    });
    expect(adminAction('PUT', '/api/admin/teams/demo/spain/areas/sales/members/ana@demo.com')).toMatchObject({
      action: 'area.member_add',
      target: 'sales / ana@demo.com',
    });
    expect(adminAction('PUT', '/api/admin/orgs/demo/ai')).toEqual({ action: 'ai.settings', org: 'demo', team: null, target: '' });
    // A check can use a connection's stored password, so who tried which address is recorded.
    expect(adminAction('POST', '/api/admin/teams/demo/spain/connections/check')).toEqual({ action: 'connection.check', org: 'demo', team: 'spain', target: '' });
    expect(adminAction('GET', '/api/admin/teams/demo/spain')).toBeNull();
  });

  it('keeps no secrets and no long texts', () => {
    expect(redact({ name: 'replica', password: 'hunter2', api_key: 'sk-ant-x', databases: ['a'], body: 'x'.repeat(50), sql: 'SELECT 1' })).toEqual({
      name: 'replica',
      password: '(hidden)',
      api_key: '(hidden)',
      databases: ['a'],
      body: '(50 characters)',
      sql: '(8 characters)',
    });
    expect(redact({ password: '' })).toEqual({ password: '' });
    expect((redact({ note: 'y'.repeat(300) }) as { note: string }).note).toHaveLength(201);
  });
});

describe('the audit log', () => {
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
  const signIn = async (email: string, team = 'demo/spain') => {
    const cookie = (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;
    await req('POST', '/api/me/team', { team }, cookie);
    return cookie;
  };

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, who).saveDataset(DATASET);
    await new Dashboards(world.services, who).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
    ana = await signIn('ana@demo.com');
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it('records administration changes, publishing and tokens, without secrets', async () => {
    expect((await req('PATCH', '/api/admin/teams/demo/spain/members/luis@demo.com', { role: 'editor' }, ana)).status).toBe(200);
    expect((await req('POST', '/api/admin/teams/demo/spain/guides', { name: 'g', description: 'd', body: 'b' }, ana)).status).toBe(200);
    expect((await req('PUT', '/api/admin/teams/demo/spain/datasets/sales_by_campaign/certified', undefined, ana)).status).toBe(200);
    expect((await req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 1 }, ana)).status).toBe(200);
    const token = await req('POST', '/api/tokens', { name: 'laptop' }, ana);
    expect(token.status).toBe(200);
    // A change that fails is not recorded.
    expect((await req('PATCH', '/api/admin/teams/demo/spain/members/nobody@demo.com', { role: 'editor' }, ana)).status).toBe(404);

    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    expect(log.status).toBe(200);
    expect(log.json.entries.map((e: { action: string; target: string }) => `${e.action} ${e.target}`)).toEqual([
      `token.create ${token.json.prefix}`,
      'dashboard.publish sales',
      'dataset.certify sales_by_campaign',
      'guide.create g',
      'member.role luis@demo.com',
    ]);
    const role = log.json.entries.at(-1);
    expect(role).toMatchObject({ actor: { name: 'Ana' }, details: { role: 'editor' }, team: { id: 'demo/spain' } });
    expect(log.json.entries[3].details).toEqual({ name: 'g', description: 'd', body: '(1 characters)' });
    expect(JSON.stringify(log.json)).not.toContain(token.json.token);
  });

  it('shows a team its own log, and the organization every team', async () => {
    const eva = await signIn('eva@demo.com', 'demo/colombia');
    expect((await req('GET', '/api/admin/teams/demo/spain/audit', undefined, eva)).status).toBe(404);
    expect((await req('GET', '/api/admin/orgs/demo/audit', undefined, eva)).status).toBe(404);
    const luis = await signIn('luis@demo.com');
    expect((await req('GET', '/api/admin/teams/demo/spain/audit', undefined, luis)).status).toBe(404);

    expect((await req('POST', '/api/admin/teams/demo/colombia/areas', { name: 'Ventas' }, ana)).status).toBe(200);
    const colombia = await req('GET', '/api/admin/teams/demo/colombia/audit', undefined, ana);
    expect(colombia.json.entries.map((e: { action: string }) => e.action)).toEqual(['area.create']);
    const org = await req('GET', '/api/admin/orgs/demo/audit', undefined, ana);
    expect(org.json.entries[0]).toMatchObject({ action: 'area.create', team: { id: 'demo/colombia' } });
    expect(org.json.entries).toHaveLength(6);
    const onlySpain = await req('GET', '/api/admin/orgs/demo/audit?team=spain', undefined, ana);
    expect(onlySpain.json.entries).toHaveLength(5);
  });

  it('pages back through older entries', async () => {
    const first = await req('GET', '/api/admin/orgs/demo/audit', undefined, ana);
    const last = first.json.entries.at(-1).id as number;
    const older = await req('GET', `/api/admin/orgs/demo/audit?before=${first.json.entries[1].id}`, undefined, ana);
    expect(older.json.entries[0].id).toBe(first.json.entries[2].id);
    expect(older.json.entries.at(-1).id).toBe(last);
    expect(older.json.more).toBe(false);
  });
});
