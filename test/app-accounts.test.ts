import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createUser, setMember } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { finishSignIn, startSignIn } from '../src/apps/accounts.js';
import { appNamed } from '../src/apps/apps.js';
import { openAppTools } from '../src/apps/toolbox.js';
import { authenticate, type Principal } from '../src/auth.js';
import { listAudit } from '../src/audit.js';
import { createToken } from '../src/admin.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';
import { startFakeApp, type FakeAppState } from './fake-app.js';

/**
 * Each person's own account in an application (MCP-10): the application's
 * sign-in (OAuth with PKCE and registration) done once per person, the token
 * sent with every call made for them, refreshed when it expires, and the
 * application deciding what each one sees.
 *
 * In the pretend CRM, Ana sees Northwind and Contoso, Luis only Contoso; the
 * team's key sees all three.
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
let fake: { url: string; state: FakeAppState; close: () => Promise<void> };
const who: Record<string, Principal> = {};
const APPS = '/api/admin/teams/demo/spain/apps';

class Browser {
  cookie = '';
  async req(method: string, path: string, body?: unknown) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      redirect: 'manual',
      headers: { host: 'localhost', ...(this.cookie ? { cookie: this.cookie } : {}), ...(method !== 'GET' ? { origin: ORIGIN } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    const text = await res.text();
    let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, location: res.headers.get('location') };
  }
}
const browsers: Record<string, Browser> = {};
async function signIn(email: string) {
  const b = new Browser();
  await b.req('POST', '/api/auth/login', { email, password: PASSWORD });
  await b.req('POST', '/api/me/team', { team: 'demo/spain' });
  return b;
}

/** A person signs in to the CRM as themselves: the platform's start, the CRM's sign-in page, and back to the platform. */
async function connect(person: 'ana' | 'luis' | 'marta') {
  const b = browsers[person]!;
  const started = await b.req('POST', '/api/me/apps/crm/sign-in');
  expect(started.status).toBe(200);
  const res = await fetch(`${started.json.url as string}&as=${person}`, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get('location')!);
  expect(back.origin + back.pathname).toBe('http://127.0.0.1:4000/api/apps/sign-in/callback');
  return b.req('GET', `${back.pathname}${back.search}`);
}

const tools = async (person: string) => openAppTools(world.services, who[person]!, { conversationId: await conversation(person), sensitive: true });
async function conversation(person: string) {
  return (await browsers[person]!.req('POST', '/api/chat', { mode: 'analysis' })).json.id as string;
}
const customers = (text: string) => (JSON.parse(/\{[\s\S]*\}/.exec(text)![0]) as { customers: { name: string }[] }).customers.map((c) => c.name);

beforeAll(async () => {
  world = await buildWorld();
  fake = await startFakeApp(0, { oauth: { people: { ana: ['C-1', 'C-2'], luis: ['C-2'], marta: [] } } });
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  await createUser(world.db, { email: 'marta@demo.com', name: 'Marta' });
  await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
  const { setPassword } = await import('../src/admin.js');
  await setPassword(world.db, { email: 'marta@demo.com', password: PASSWORD });
  for (const [person, email] of [
    ['ana', 'ana@demo.com'],
    ['luis', 'luis@demo.com'],
    ['marta', 'marta@demo.com'],
  ] as const) {
    who[person] = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email })).token))!;
    browsers[person] = await signIn(email);
  }
});
afterAll(async () => {
  await fake?.close();
  await world?.db.close();
});

describe('an application of each person’s account', () => {
  it('is added without a key of the team’s; its tools are read with the lead’s account once connected', async () => {
    const ana = browsers['ana']!;
    expect((await ana.req('POST', APPS, { name: 'crm', description: 'Customers', url: fake.url, sign_in: 'nobody' })).json.code).toBe('app.bad_sign_in');
    expect((await ana.req('POST', APPS, { name: 'crm', description: 'Customers', url: fake.url, sign_in: 'person' })).json).toEqual({ ok: true, tools: 0, needs_account: true });
    expect((await ana.req('GET', '/api/me/apps')).json.apps).toEqual([{ name: 'crm', description: 'Customers', sign_in: 'person', connected_at: null }]);

    const back = await connect('ana');
    expect(back.status).toBe(302);
    expect(back.location).toBe('/security?app=crm#apps');
    expect((await ana.req('GET', '/api/me/apps')).json.apps[0].connected_at).toMatch(/^\d{4}-/);
    const listed = (await ana.req('GET', APPS)).json.apps[0];
    expect(listed).toMatchObject({ sign_in: 'person', accounts: 1, has_secret: false });
    expect(listed.tools.map((t: { name: string }) => t.name)).toContain('whoami');
    for (const tool of ['find_customer', 'whoami']) expect((await ana.req('PUT', `${APPS}/crm/tools/${tool}`, { class: 'read' })).status).toBe(200);
    // The platform registered itself once, with its own address to come back to.
    expect([...fake.state.oauth!.clients.values()]).toEqual([{ redirect_uris: ['http://127.0.0.1:4000/api/apps/sign-in/callback'] }]);
  });

  it('calls as each person: the application decides what they see; who has not connected is told how', async () => {
    const anas = await tools('ana');
    expect((await anas.call('app_crm__whoami', {})).text).toContain('ana');
    expect(customers((await anas.call('app_crm__find_customer', { name: '' })).text)).toEqual(['Northwind', 'Contoso']);
    await anas.close();

    const luis = await tools('luis');
    const refused = await luis.call('app_crm__find_customer', { name: '' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/own account.*Security › Applications/);
    await luis.close();
    expect(fake.state.calls.filter((c) => c.tool === 'find_customer').map((c) => c.as)).toEqual(['ana']);

    expect((await connect('luis')).location).toBe('/security?app=crm#apps');
    const again = await tools('luis');
    expect((await again.call('app_crm__whoami', {})).text).toContain('luis');
    expect(customers((await again.call('app_crm__find_customer', { name: '' })).text)).toEqual(['Contoso']);
    await again.close();
  });

  it('refreshes an expired token by itself, and asks to connect again when the application no longer takes it', async () => {
    const o = fake.state.oauth!;
    for (const t of o.tokens.values()) if (t.person === 'ana') t.until = 0;
    const box = await tools('ana');
    expect((await box.call('app_crm__whoami', {})).text).toContain('ana');
    expect(o.refreshed).toBe(1);
    await box.close();

    // Signed out at the application: nothing to refresh with.
    for (const t of o.tokens.values()) if (t.person === 'ana') t.until = 0;
    o.refresh.clear();
    const after = await tools('ana');
    const refused = await after.call('app_crm__whoami', {});
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/own account/);
    await after.close();
    // Its account was dropped: Ana sees it to connect again.
    expect((await browsers['ana']!.req('GET', '/api/me/apps')).json.apps[0].connected_at).toBeNull();
    expect((await connect('ana')).location).toBe('/security?app=crm#apps');
  });

  it('reads a live tile with each viewer’s account, never serving one person’s rows to another', async () => {
    const sql = "SELECT name FROM {{app:crm.find_customer(name = '')}} ORDER BY name";
    await new Workspace(world.services, who['ana']!).saveDataset({ name: 'my_customers', description: 'Customers the viewer may see.', sql, parameters: [] });
    const rows = async (person: string) => (await new Workspace(world.services, who[person]!).datasetRows('my_customers', {})).rows.map((r) => r[0]);
    expect(await rows('ana')).toEqual(['Contoso', 'Northwind']);
    expect(await rows('luis')).toEqual(['Contoso']);
    expect(await rows('ana')).toEqual(['Contoso', 'Northwind']);
    await expect(new Workspace(world.services, who['marta']!).datasetRows('my_customers', {})).rejects.toMatchObject({ code: 'app.account' });
  });

  it('falls back to the team’s key for who has not connected, when the lead allows it', async () => {
    const ana = browsers['ana']!;
    expect((await ana.req('PATCH', `${APPS}/crm`, { sign_in: 'person_or_team', header_name: 'X-API-Key', secret: 'test-key' })).status).toBe(200);
    const marta = await tools('marta');
    expect((await marta.call('app_crm__whoami', {})).text).toContain('team');
    expect(customers((await marta.call('app_crm__find_customer', { name: '' })).text)).toEqual(['Northwind', 'Contoso', 'Fabrikam']);
    await marta.close();
    // Who connected still goes as themselves.
    const luis = await tools('luis');
    expect((await luis.call('app_crm__whoami', {})).text).toContain('luis');
    await luis.close();
  });

  it('keeps a sign-in for the person who started it, once and briefly; disconnecting forgets the account', async () => {
    const services = { db: world.db, box: world.services.pool.box, publicUrl: 'http://127.0.0.1:4000' };
    const row = await appNamed(world.db, who['marta']!.teamId, 'crm');
    const { url } = await startSignIn(services, row, who['marta']!.userId);
    const back = new URL((await fetch(`${url}&as=marta`, { redirect: 'manual' })).headers.get('location')!);
    const state = back.searchParams.get('state')!;
    const code = back.searchParams.get('code')!;
    await expect(finishSignIn(services, { state, code, userId: who['luis']!.userId })).rejects.toMatchObject({ code: 'app.sign_in_expired' });
    // The attempt by someone else used it up.
    await expect(finishSignIn(services, { state, code, userId: who['marta']!.userId })).rejects.toMatchObject({ code: 'app.sign_in_expired' });
    // An error from the application lands back on the page that says so.
    expect((await browsers['marta']!.req('GET', '/api/apps/sign-in/callback?error=access_denied')).location).toBe('/security?app_error=access_denied#apps');

    expect((await browsers['luis']!.req('DELETE', '/api/me/apps/crm')).json).toEqual({ ok: true });
    expect((await browsers['luis']!.req('GET', '/api/me/apps')).json.apps[0].connected_at).toBeNull();
    const { entries } = await listAudit(world.db, { organizationId: who['luis']!.organizationId, teamId: who['luis']!.teamId });
    expect(entries.filter((e) => e.action.startsWith('app.account')).map((e) => [e.action, e.actor?.name])).toEqual(
      expect.arrayContaining([
        ['app.account_disconnect', 'Luis'],
        ['app.account_connect', 'Luis'],
        ['app.account_connect', 'Ana'],
      ]),
    );
  });

  it('forgets every account when the application moves to another address', async () => {
    const ana = browsers['ana']!;
    const other = await startFakeApp(0, { oauth: { people: { ana: ['C-1'] } } });
    try {
      expect((await ana.req('PATCH', `${APPS}/crm`, { url: other.url, header_name: 'X-API-Key', secret: 'test-key' })).status).toBe(200);
      expect((await ana.req('GET', APPS)).json.apps[0].accounts).toBe(0);
    } finally {
      await other.close();
    }
  });

  it('forgets a person’s accounts when they leave the team', async () => {
    const { removeMember } = await import('../src/admin.js');
    const row = await appNamed(world.db, who['luis']!.teamId, 'crm');
    await world.db.query('INSERT INTO app_accounts (app_id, user_id, tokens) VALUES ($1, $2, $3)', [row.id, who['luis']!.userId, world.services.pool.box.seal('{}')]);
    await removeMember(world.db, { team: 'demo/spain', email: 'luis@demo.com' });
    expect((await world.db.query('SELECT 1 FROM app_accounts WHERE user_id = $1', [who['luis']!.userId])).length).toBe(0);
  });
});
