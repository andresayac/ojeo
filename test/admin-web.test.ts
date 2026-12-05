import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { createUser, setPassword } from '../src/admin.js';
import { setInstallationAdmin } from '../src/access.js';
import type { MailMessage, Mailer } from '../src/mail.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/** Administration screens' API: scope, invitations, members, areas, connections, plugins, organizations, recovery. */

const ORIGIN = 'http://localhost';
let world: World;
let withMail: Hono;
let withoutMail: Hono;
const outbox: MailMessage[] = [];
const mailer: Mailer = {
  async send(message) {
    outbox.push(message);
  },
};

class Browser {
  cookie = '';
  constructor(readonly app: () => Hono) {}
  async req(method: string, path: string, body?: unknown) {
    const res = await this.app().request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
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
    return { status: res.status, json, text };
  }
  login(email: string, password = PASSWORD) {
    return this.req('POST', '/api/auth/login', { email, password });
  }
}

const browser = (mail = true) => new Browser(() => (mail ? withMail : withoutMail));
async function signedIn(email: string, mail = true) {
  const b = browser(mail);
  expect((await b.login(email)).status).toBe(200);
  return b;
}

/** The secret part of the last link sent to someone. */
function lastLink(to: string, kind: 'invite' | 'reset'): string {
  const mail = [...outbox].reverse().find((m) => m.to === to);
  const match = mail && new RegExp(`/${kind}/([A-Za-z0-9_-]+)`).exec(mail.text);
  if (!match) throw new Error(`No ${kind} link was sent to ${to}`);
  return match[1]!;
}

async function eventually<T>(read: () => T | undefined): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
}

beforeAll(async () => {
  world = await buildWorld();
  withMail = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', mailer }).app as unknown as Hono;
  withoutMail = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
});

afterAll(async () => {
  await world?.db.close();
});

describe('who can administer what', () => {
  it('tells each person what they manage', async () => {
    const ana = await signedIn('ana@demo.com');
    expect((await ana.req('GET', '/api/me')).json.admin).toEqual({
      installation: false,
      organizations: [],
      teams: [{ id: 'demo/spain', name: 'Spain', organization: 'Demo Company' }],
    });
    const luis = await signedIn('luis@demo.com');
    expect((await luis.req('GET', '/api/me')).json.admin.teams).toEqual([]);
  });

  it('hides teams a person does not lead', async () => {
    const luis = await signedIn('luis@demo.com');
    expect((await luis.req('GET', '/api/admin/teams/demo/spain')).status).toBe(404);
    const ana = await signedIn('ana@demo.com');
    expect((await ana.req('GET', '/api/admin/teams/demo/colombia')).status).toBe(404);
    expect((await ana.req('GET', '/api/admin/installation')).status).toBe(404);
    expect((await ana.req('GET', '/api/admin/orgs/demo')).status).toBe(404);
    expect((await browser().req('GET', '/api/admin/teams/demo/spain')).status).toBe(401);
  });

  it('shows the lead their team without credentials', async () => {
    const ana = await signedIn('ana@demo.com');
    const r = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(r.status).toBe(200);
    expect(r.json.members.map((m: { email: string; role: string }) => `${m.email}:${m.role}`)).toEqual(['ana@demo.com:lead', 'luis@demo.com:viewer']);
    expect(r.json.connections[0]).toMatchObject({ name: 'replica', username: 'reader_es', databases: ['sales_es'] });
    expect(r.text).not.toContain('secret-spain');
    expect(r.text).not.toContain('"secret"');
    expect(r.json.plugins.find((p: { name: string }) => p.name === 'core')).toMatchObject({ builtin: true, enabled: true });
  });
});

describe('invitations', () => {
  it('invites a new person by email, who creates their account and lands in the team', async () => {
    const ana = await signedIn('ana@demo.com');
    const sent = await ana.req('POST', '/api/admin/teams/demo/spain/invitations', { email: 'New.Person@demo.com', role: 'editor' });
    expect(sent.json).toMatchObject({ email: 'new.person@demo.com', sent: true });
    expect(sent.json.url).toBeUndefined();
    const token = lastLink('new.person@demo.com', 'invite');

    const guest = browser();
    const view = await guest.req('GET', `/api/invitations/${token}`);
    expect(view.json).toMatchObject({ email: 'new.person@demo.com', team: 'Spain', role: 'editor', status: 'open', account_exists: false });
    expect((await guest.req('POST', `/api/invitations/${token}/accept`, { name: 'New', password: 'short' })).status).toBe(400);
    expect((await guest.req('POST', `/api/invitations/${token}/accept`, { name: 'New Person', password: 'a long enough password' })).status).toBe(200);
    const me = await guest.req('GET', '/api/me');
    expect(me.json.user.email).toBe('new.person@demo.com');
    expect(me.json.active_team).toBe('demo/spain');
    expect(me.json.teams[0].role).toBe('editor');

    expect((await browser().req('POST', `/api/invitations/${token}/accept`, { name: 'X', password: 'another long password' })).json.error).toMatch(
      /already used/,
    );
  });

  it('gives the link to copy when there is no email, and existing people accept it signed in', async () => {
    const ana = await signedIn('ana@demo.com', false);
    const sent = await ana.req('POST', '/api/admin/teams/demo/spain/invitations', { email: 'eva@demo.com', role: 'viewer' });
    expect(sent.json.sent).toBe(false);
    const token = /\/invite\/([\w-]+)$/.exec(sent.json.url)![1]!;

    expect((await browser().req('POST', `/api/invitations/${token}/accept`, { name: 'Eva', password: 'whatever password' })).json.error).toMatch(
      /already an account/,
    );
    const luis = await signedIn('luis@demo.com');
    expect((await luis.req('POST', `/api/invitations/${token}/accept`)).status).toBe(403);
    const eva = await signedIn('eva@demo.com');
    expect((await eva.req('GET', `/api/invitations/${token}`)).json).toMatchObject({ account_exists: true, signed_in_as: 'eva@demo.com' });
    expect((await eva.req('POST', `/api/invitations/${token}/accept`)).status).toBe(200);
    expect((await eva.req('GET', '/api/me')).json.teams.map((t: { id: string }) => t.id).sort()).toEqual(['demo/colombia', 'demo/spain']);
  });

  it('lists, renews and withdraws pending invitations', async () => {
    const ana = await signedIn('ana@demo.com', false);
    const first = await ana.req('POST', '/api/admin/teams/demo/spain/invitations', { email: 'later@demo.com', role: 'viewer' });
    const oldToken = /\/invite\/([\w-]+)$/.exec(first.json.url)![1]!;
    let view = await ana.req('GET', '/api/admin/teams/demo/spain');
    const pending = view.json.invitations.find((i: { email: string }) => i.email === 'later@demo.com');
    expect(pending).toMatchObject({ role: 'viewer', expired: false, invitedBy: 'Ana' });

    const renewed = await ana.req('POST', `/api/admin/teams/demo/spain/invitations/${pending.id}/renew`);
    expect(renewed.json.url).not.toContain(oldToken);
    expect((await browser().req('GET', `/api/invitations/${oldToken}`)).status).toBe(404);

    view = await ana.req('GET', '/api/admin/teams/demo/spain');
    const current = view.json.invitations.find((i: { email: string }) => i.email === 'later@demo.com');
    expect((await ana.req('DELETE', `/api/admin/teams/demo/spain/invitations/${current.id}`)).status).toBe(200);
    const newToken = /\/invite\/([\w-]+)$/.exec(renewed.json.url)![1]!;
    expect((await browser().req('GET', `/api/invitations/${newToken}`)).status).toBe(404);
    // Another team's lead cannot touch it.
    const eva = await signedIn('eva@demo.com');
    expect((await eva.req('DELETE', `/api/admin/teams/demo/spain/invitations/${current.id}`)).status).toBe(404);
  });

  it('refuses bad roles and emails', async () => {
    const ana = await signedIn('ana@demo.com');
    expect((await ana.req('POST', '/api/admin/teams/demo/spain/invitations', { email: 'x@demo.com', role: 'owner' })).status).toBe(400);
    expect((await ana.req('POST', '/api/admin/teams/demo/spain/invitations', { email: 'not an email', role: 'viewer' })).status).toBe(400);
  });
});

describe('members and areas', () => {
  it('keeps at least one lead', async () => {
    const ana = await signedIn('ana@demo.com');
    const last = await ana.req('PATCH', '/api/admin/teams/demo/spain/members/ana@demo.com', { role: 'editor' });
    expect(last.json).toMatchObject({ error: expect.stringMatching(/at least one lead/), code: 'team.last_lead', params: {} });
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/members/ana@demo.com')).json.error).toMatch(/at least one lead/);
    const missing = await ana.req('PATCH', '/api/admin/teams/demo/spain/members/nobody@demo.com', { role: 'viewer' });
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ code: 'member.not_in_team', params: { p1: 'nobody@demo.com' } });
  });

  it('changes roles and removes members', async () => {
    const ana = await signedIn('ana@demo.com');
    expect((await ana.req('PATCH', '/api/admin/teams/demo/spain/members/luis@demo.com', { role: 'editor' })).status).toBe(200);
    let view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.members.find((m: { email: string }) => m.email === 'luis@demo.com').role).toBe('editor');
    expect((await ana.req('PATCH', '/api/admin/teams/demo/spain/members/luis@demo.com', { role: 'viewer' })).status).toBe(200);
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/members/eva@demo.com')).status).toBe(200);
    view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.members.some((m: { email: string }) => m.email === 'eva@demo.com')).toBe(false);
  });

  it('creates, fills, renames and deletes areas', async () => {
    const ana = await signedIn('ana@demo.com');
    const created = await ana.req('POST', '/api/admin/teams/demo/spain/areas', { name: 'Marketing Spain' });
    expect(created.json).toEqual({ id: 'marketing-spain', name: 'Marketing Spain' });
    expect((await ana.req('PUT', '/api/admin/teams/demo/spain/areas/marketing-spain/members/luis@demo.com')).status).toBe(200);
    expect((await ana.req('PUT', '/api/admin/teams/demo/spain/areas/marketing-spain/members/eva@demo.com')).json.error).toMatch(/not a member/);
    expect((await ana.req('PATCH', '/api/admin/teams/demo/spain/areas/marketing-spain', { name: 'Marketing' })).status).toBe(200);
    let view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.areas).toEqual([{ id: 'marketing-spain', name: 'Marketing', members: ['luis@demo.com'], dashboards: 0 }]);
    expect(view.json.members.find((m: { email: string }) => m.email === 'luis@demo.com').areas).toEqual(['marketing-spain']);
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/areas/marketing-spain/members/luis@demo.com')).status).toBe(200);
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/areas/marketing-spain')).status).toBe(200);
    view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.areas).toEqual([]);
  });
});

describe('connections and plugins', () => {
  it('checks a credential before saving and warns about extra databases', async () => {
    const ana = await signedIn('ana@demo.com');
    const base = '/api/admin/teams/demo/spain/connections';
    const check = await ana.req('POST', `${base}/check`, { url: 'http://ch2.local:8123', username: 'reader', password: 'secret-spain' });
    expect(check.json.databases).toEqual(['sales_es', 'hr']);
    const bad = await ana.req('POST', base, { name: 'second', url: 'http://ch2.local:8123', username: 'reader', password: 'secret-spain', databases: ['nope'] });
    expect(bad.json.error).toMatch(/does not reach: nope/);
    expect((await ana.req('POST', base, { name: 'second', url: 'ftp://x', username: 'r', password: 'p', databases: ['hr'] })).status).toBe(400);
    const saved = await ana.req('POST', base, {
      name: 'second',
      url: 'http://ch2.local:8123/',
      username: 'reader',
      password: 'secret-spain',
      databases: ['hr'],
      timeout_s: 30,
    });
    expect(saved.json).toEqual({ ok: true, extra: ['sales_es'] });
    const view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.connections.find((c: { name: string }) => c.name === 'second')).toMatchObject({
      url: 'http://ch2.local:8123',
      databases: ['hr'],
      timeout_s: 30,
      max_rows: 10000,
      datasets: 0,
    });
  });

  it('edits databases with the stored credential, tests and deletes', async () => {
    const ana = await signedIn('ana@demo.com');
    const base = '/api/admin/teams/demo/spain/connections';
    expect((await ana.req('POST', `${base}/check`, { name: 'replica' })).json.databases).toEqual(['sales_es', 'hr']);
    expect((await ana.req('PATCH', `${base}/replica`, { databases: ['sales_es', 'hr'] })).json).toEqual({ ok: true, extra: [] });
    expect((await ana.req('POST', `${base}/replica/test`)).json).toEqual({ ok: true, missing: [], extra: [] });
    // A new password that reaches other databases is refused for the chosen ones.
    expect((await ana.req('PATCH', `${base}/replica`, { password: 'other' })).json.error).toMatch(/does not reach/);
    expect((await ana.req('PATCH', `${base}/replica`, { databases: ['sales_es'] })).status).toBe(200);
    expect((await ana.req('DELETE', `${base}/second`)).status).toBe(200);
    expect((await ana.req('POST', `${base}/second/test`)).status).toBe(400);
  });

  it('enables and disables plugins for the team', async () => {
    const ana = await signedIn('ana@demo.com');
    expect((await ana.req('PUT', '/api/admin/teams/demo/spain/plugins/funnel')).status).toBe(200);
    let view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.plugins.find((p: { name: string }) => p.name === 'funnel').enabled).toBe(true);
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/plugins/funnel')).status).toBe(200);
    view = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(view.json.plugins.find((p: { name: string }) => p.name === 'funnel').enabled).toBe(false);
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/plugins/core')).status).toBe(400);
  });
});

describe('installation and organization admins', () => {
  it('lets the installation admin create organizations and invite their admin', async () => {
    await setInstallationAdmin(world.db, { email: 'eva@demo.com', admin: true });
    const eva = await signedIn('eva@demo.com');
    expect((await eva.req('GET', '/api/me')).json.admin.installation).toBe(true);
    const created = await eva.req('POST', '/api/admin/organizations', { name: 'Acme Corp', id: 'acme' });
    expect(created.json).toEqual({ id: 'acme', name: 'Acme Corp' });
    const inst = await eva.req('GET', '/api/admin/installation');
    expect(inst.json.organizations.map((o: { id: string }) => o.id)).toEqual(['acme', 'demo']);
    expect(inst.json.people.find((p: { email: string }) => p.email === 'eva@demo.com').installation_admin).toBe(true);

    const sent = await eva.req('POST', '/api/admin/orgs/acme/invitations', { email: 'boss@acme.com' });
    expect(sent.json.sent).toBe(true);
    const token = lastLink('boss@acme.com', 'invite');
    const boss = browser();
    expect((await boss.req('GET', `/api/invitations/${token}`)).json).toMatchObject({ kind: 'organization', organization: 'Acme Corp', role: null });
    expect((await boss.req('POST', `/api/invitations/${token}/accept`, { name: 'Boss', password: 'boss password 123' })).status).toBe(200);
    const me = await boss.req('GET', '/api/me');
    expect(me.json.admin.organizations).toEqual([{ id: 'acme', name: 'Acme Corp' }]);
    expect(me.json.teams).toEqual([]);
  });

  it('lets an organization admin create and rename teams, and manage them', async () => {
    const boss = browser();
    expect((await boss.login('boss@acme.com', 'boss password 123')).status).toBe(200);
    const team = await boss.req('POST', '/api/admin/orgs/acme/teams', { name: 'Ventas España' });
    expect(team.json).toEqual({ id: 'ventas-espana', name: 'Ventas España', ref: 'acme/ventas-espana' });
    expect((await boss.req('PATCH', '/api/admin/orgs/acme/teams/ventas-espana', { id: 'sales', name: 'Sales' })).json.ref).toBe('acme/sales');
    const org = await boss.req('GET', '/api/admin/orgs/acme');
    expect(org.json.teams).toEqual([{ id: 'sales', name: 'Sales', members: 0, leads: [] }]);
    expect(org.json.admins).toEqual([{ email: 'boss@acme.com', name: 'Boss' }]);
    // The organization admin manages the team without being in it, and cannot see other organizations.
    expect((await boss.req('GET', '/api/admin/teams/acme/sales')).json.can_manage_organization).toBe(true);
    expect((await boss.req('GET', '/api/admin/teams/demo/spain')).status).toBe(404);
    expect((await boss.req('GET', '/api/admin/orgs/demo')).status).toBe(404);
    expect((await boss.req('DELETE', '/api/admin/orgs/acme/admins/boss@acme.com')).json.error).toMatch(/at least one admin/);
    expect((await boss.req('POST', '/api/admin/organizations', { name: 'Mine' })).status).toBe(404);
  });
});

describe('password recovery', () => {
  beforeAll(async () => {
    await createUser(world.db, { email: 'forgetful@demo.com', name: 'Forgetful' });
    await setPassword(world.db, { email: 'forgetful@demo.com', password: PASSWORD });
  });

  it('emails a one-time link that sets a new password and closes sessions', async () => {
    const old = await signedIn('forgetful@demo.com');
    expect((await browser().req('GET', '/api/auth/options')).json).toEqual({ mail: true, locale: 'en-US', sso: null });
    expect((await browser().req('POST', '/api/auth/forgot', { email: 'forgetful@demo.com' })).json).toEqual({ ok: true, mail: true });
    const token = await eventually(() => {
      try {
        return lastLink('forgetful@demo.com', 'reset');
      } catch {
        return undefined;
      }
    });
    const guest = browser();
    expect((await guest.req('GET', `/api/auth/reset/${token}`)).json).toEqual({ email: 'forgetful@demo.com' });
    expect((await guest.req('POST', '/api/auth/reset', { token, password: 'short' })).status).toBe(400);
    expect((await guest.req('POST', '/api/auth/reset', { token, password: 'a brand new password' })).status).toBe(200);
    expect((await guest.req('POST', '/api/auth/reset', { token, password: 'yet another password' })).status).toBe(400);
    expect((await old.req('GET', '/api/me')).status).toBe(401);
    expect((await browser().login('forgetful@demo.com', 'a brand new password')).status).toBe(200);
  });

  it('answers the same for unknown emails and without mail', async () => {
    const before = outbox.length;
    expect((await browser().req('POST', '/api/auth/forgot', { email: 'ghost@demo.com' })).json).toEqual({ ok: true, mail: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(outbox.length).toBe(before);
    expect((await browser(false).req('POST', '/api/auth/forgot', { email: 'forgetful@demo.com' })).json).toEqual({ ok: true, mail: false });
    expect((await browser(false).req('GET', '/api/auth/options')).json).toEqual({ mail: false, locale: 'en-US', sso: null });
  });

  it('lets the installation admin create a reset link', async () => {
    const eva = await signedIn('eva@demo.com');
    const link = await eva.req('POST', '/api/admin/people/reset-link', { email: 'luis@demo.com' });
    const token = /\/reset\/([\w-]+)$/.exec(link.json.url)![1]!;
    expect((await browser().req('GET', `/api/auth/reset/${token}`)).json.email).toBe('luis@demo.com');
    const ana = await signedIn('ana@demo.com');
    expect((await ana.req('POST', '/api/admin/people/reset-link', { email: 'luis@demo.com' })).status).toBe(404);
  });
});
