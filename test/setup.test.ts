import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { createUser, setPassword } from '../src/admin.js';
import { setInstallationAdmin } from '../src/access.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/** First run: the installation admin reaches a first dashboard without visiting every administration screen. */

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
const signIn = async (email: string) => (await req('POST', '/api/auth/login', { email, password: PASSWORD }, '')).cookie;

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  for (const [email, name] of [
    ['root@new.com', 'Root'],
    ['someone@new.com', 'Someone'],
  ] as const) {
    await createUser(world.db, { email, name });
    await setPassword(world.db, { email, password: PASSWORD });
  }
  await setInstallationAdmin(world.db, { email: 'root@new.com', admin: true });
});

afterAll(async () => {
  await world?.db.close();
});

describe('the first run', () => {
  it('creates the organization and its first team, with the admin as their admin and lead', async () => {
    const someone = await signIn('someone@new.com');
    expect(await req('POST', '/api/setup', { organization: 'Acme', team: 'Sales' }, someone)).toMatchObject({ status: 403, json: { code: 'setup.not_admin' } });

    const root = await signIn('root@new.com');
    expect((await req('GET', '/api/me', undefined, root)).json).toMatchObject({ teams: [], active_team: null });
    expect(await req('POST', '/api/setup', { organization: '', team: 'Sales' }, root)).toMatchObject({ status: 400, json: { code: 'org.name_required' } });
    const done = await req('POST', '/api/setup', { organization: 'Acme Retail', team: 'Online sales' }, root);
    expect(done).toMatchObject({ status: 200, json: { organization: 'acme-retail', team: 'acme-retail/online-sales' } });
    const me = (await req('GET', '/api/me', undefined, root)).json;
    expect(me).toMatchObject({ active_team: 'acme-retail/online-sales', teams: [{ id: 'acme-retail/online-sales', role: 'lead' }] });
    expect(me.admin.organizations).toContainEqual({ id: 'acme-retail', name: 'Acme Retail' });
    // Only once: afterwards teams are made in Administration.
    expect(await req('POST', '/api/setup', { organization: 'Again', team: 'Again' }, root)).toMatchObject({ status: 400, json: { code: 'setup.done' } });
    const log = await req('GET', '/api/admin/orgs/acme-retail/audit', undefined, root);
    expect(log.json.entries[0]).toMatchObject({ action: 'setup', target: 'acme-retail/online-sales' });
  });

  it('lists what is left before the first dashboard, and who can do it', async () => {
    const root = await signIn('root@new.com');
    expect((await req('GET', '/api/getting-started', undefined, root)).json).toEqual({
      team: 'acme-retail/online-sales',
      organization: 'acme-retail',
      connection: false,
      ai: false,
      dashboard: false,
      can_connect: true,
      can_set_ai: true,
      can_import: true,
    });
    // A viewer of an existing team sees the same list, with nothing to do.
    const luis = await signIn('luis@demo.com');
    await req('POST', '/api/me/team', { team: 'demo/spain' }, luis);
    expect((await req('GET', '/api/getting-started', undefined, luis)).json).toMatchObject({ connection: true, can_connect: false, can_set_ai: false });
  });
});
