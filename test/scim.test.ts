import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addOrganizationAdmin } from '../src/access.js';
import { createOrganization, createTeam, createUser, listPeople, setMember } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/** SCIM 2.0: the organization's directory creates, groups and deactivates its people. */

const ORIGIN = 'http://localhost';
const BASE = 'http://127.0.0.1:4000/scim/v2';

let world: World;
let app: Hono;

/** A browser: its cookies kept between requests. */
class Browser {
  cookies = new Map<string, string>();
  async req(method: string, path: string, body?: unknown) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        host: 'localhost',
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      const [k, ...v] = pair!.split('=');
      this.cookies.set(k!, v.join('='));
    }
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  }
}

async function signIn(email: string) {
  const b = new Browser();
  const r = await b.req('POST', '/api/auth/login', { email, password: PASSWORD });
  return { browser: b, status: r.status, json: r.json };
}

/** The directory: its requests with the organization's token, as directories send them. */
function directory(token: string | undefined) {
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`${ORIGIN}/scim/v2${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/scim+json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, type: res.headers.get('content-type') ?? '', location: res.headers.get('location') ?? '', json: (text ? JSON.parse(text) : undefined) as any };
  };
}

const user = (email: string, over: Record<string, unknown> = {}) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName: email,
  name: { givenName: email.split('@')[0], familyName: 'Directory' },
  emails: [{ value: email, type: 'work', primary: true }],
  active: true,
  ...over,
});
const patch = (...Operations: unknown[]) => ({ schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations });

const teamsOf = async (email: string) =>
  (
    await world.db.query<{ ref: string }>(
      `SELECT t.slug || ':' || m.role || ':' || coalesce(m.managed_by, 'admin') AS ref FROM team_members m JOIN teams t ON t.id = m.team_id JOIN users u ON u.id = m.user_id
        WHERE u.email = $1 ORDER BY t.slug`,
      [email],
    )
  ).map((r) => r.ref);

let admin: Browser;
let scim: ReturnType<typeof directory>;
const ids: Record<string, string> = {};

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
  admin = (await signIn('ana@demo.com')).browser;
});

afterAll(async () => {
  await world?.db.close();
});

describe('the directory’s token', () => {
  it('is created by an organization admin, shown once, and kept as its hash', async () => {
    const luis = (await signIn('luis@demo.com')).browser;
    expect((await luis.req('POST', '/api/admin/orgs/demo/scim-token', {})).status).toBe(404);

    const before = await admin.req('GET', '/api/admin/orgs/demo');
    expect(before.json.scim).toEqual({ url: BASE, token: null, people: { active: 0, inactive: 0 }, groups: 0, ready: false });

    const created = await admin.req('POST', '/api/admin/orgs/demo/scim-token', {});
    expect(created.status).toBe(200);
    expect(created.json.token).toMatch(/^scim_[\w-]{40,}$/);
    expect(created.json.token.startsWith(created.json.prefix)).toBe(true);
    scim = directory(created.json.token);

    const after = await admin.req('GET', '/api/admin/orgs/demo');
    expect(after.json.scim.token).toMatchObject({ prefix: created.json.prefix, last_used_at: null });
    expect(JSON.stringify(after.json)).not.toContain(created.json.token);
    const stored = await world.db.query<{ token_hash: string }>('SELECT token_hash FROM scim_tokens');
    expect(stored[0]!.token_hash).not.toContain(created.json.token);
    const log = await admin.req('GET', '/api/admin/orgs/demo/audit');
    expect(log.json.entries[0]).toMatchObject({ action: 'org.scim_token' });
    expect(JSON.stringify(log.json)).not.toContain(created.json.token);
  });

  it('is asked of every request, and answers as SCIM does', async () => {
    for (const token of [undefined, 'scim_wrong', 'not-a-scim-token']) {
      const r = await directory(token)('GET', '/Users');
      expect(r.status).toBe(401);
      expect(r.type).toContain('application/scim+json');
      expect(r.json).toMatchObject({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '401' });
    }
    const config = await scim('GET', '/ServiceProviderConfig');
    expect(config.status).toBe(200);
    expect(config.type).toContain('application/scim+json');
    expect(config.json).toMatchObject({ patch: { supported: true }, filter: { supported: true }, bulk: { supported: false } });
    expect((await scim('GET', '/ResourceTypes')).json.Resources.map((r: { id: string }) => r.id)).toEqual(['User', 'Group']);
    expect((await scim('GET', '/Schemas/urn:ietf:params:scim:schemas:core:2.0:User')).json.name).toBe('User');
    expect((await scim('GET', '/Nothing')).status).toBe(404);
    const org = await admin.req('GET', '/api/admin/orgs/demo');
    expect(org.json.scim.token.last_used_at).not.toBeNull();
  });

  it('works only once the organization has single sign-on, within its domains', async () => {
    const r = await scim('POST', '/Users', user('marta@demo.com'));
    expect(r.status).toBe(400);
    expect(r.json.detail).toContain('single sign-on');

    const team = async (slug: string) => (await world.db.query<{ id: string }>('SELECT id FROM teams WHERE slug = $1', [slug]))[0]!.id;
    const rules = [
      { group: 'Sales Spain', team: await team('spain'), role: 'editor' },
      { group: 'Spain leads', team: await team('spain'), role: 'lead' },
      // Entra sends groups by id: a rule may name one so.
      { group: '7f1c0a52-colombia', team: await team('colombia'), role: 'viewer' },
    ];
    await world.db.query(
      `INSERT INTO organization_sso (organization_id, issuer, client_id, client_secret, label, domains, rules)
       SELECT id, 'https://login.example.com', 'app', 'v1:sealed', 'Company login', ARRAY['demo.com'], $1::jsonb FROM organizations WHERE slug = 'demo'`,
      [JSON.stringify(rules)],
    );
    expect((await admin.req('GET', '/api/admin/orgs/demo')).json.scim.ready).toBe(true);
  });
});

describe('people', () => {
  it('creates someone new, without a password, with no team until their groups give one', async () => {
    const r = await scim('POST', '/Users', user('marta@demo.com', { externalId: 'entra-marta', name: { givenName: 'Marta', familyName: 'Ruiz' } }));
    expect(r.status).toBe(201);
    expect(r.location).toBe(`${BASE}/Users/${r.json.id}`);
    expect(r.json).toMatchObject({ userName: 'marta@demo.com', externalId: 'entra-marta', displayName: 'Marta Ruiz', active: true, emails: [{ value: 'marta@demo.com', primary: true }], groups: [] });
    ids.marta = r.json.id;
    const row = await world.db.query<{ password_hash: string | null; name: string }>('SELECT password_hash, name FROM users WHERE id = $1', [ids.marta]);
    expect(row[0]).toEqual({ password_hash: null, name: 'Marta Ruiz' });
    expect(await teamsOf('marta@demo.com')).toEqual([]);
    expect((await scim('POST', '/Users', user('marta@demo.com'))).json).toMatchObject({ status: '409', scimType: 'uniqueness' });
  });

  it('takes over someone who already has an account here, and refuses whom it may not manage', async () => {
    const luis = await scim('POST', '/Users', user('luis@demo.com', { userName: 'luis.upn@corp.demo.com' }));
    expect(luis.status).toBe(201);
    ids.luis = luis.json.id;

    expect((await scim('POST', '/Users', user('someone@elsewhere.com'))).json).toMatchObject({ status: '400', scimType: 'invalidValue' });
    expect((await scim('POST', '/Users', { userName: 'no-email' })).json).toMatchObject({ status: '400', scimType: 'invalidValue' });
    // An installation admin, and someone of another organization, keep their own way in.
    await createUser(world.db, { email: 'root@demo.com', name: 'Root' });
    await world.db.query("UPDATE users SET is_admin = true WHERE email = 'root@demo.com'");
    expect((await scim('POST', '/Users', user('root@demo.com'))).json).toMatchObject({ status: '409' });
    await createOrganization(world.db, { name: 'Other', slug: 'other' });
    await createTeam(world.db, { organization: 'other', name: 'Ops' });
    await createUser(world.db, { email: 'olga@demo.com', name: 'Olga' });
    await setMember(world.db, { team: 'other/ops', email: 'olga@demo.com', role: 'lead' });
    const olga = await scim('POST', '/Users', user('olga@demo.com'));
    expect(olga.json).toMatchObject({ status: '409' });
    expect(olga.json.detail).toContain('another organization');
  });

  it('finds people as directories look for them', async () => {
    const byName = await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "LUIS.UPN@corp.demo.com"')}`);
    expect(byName.json).toMatchObject({ schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 1, startIndex: 1 });
    expect(byName.json.Resources[0].id).toBe(ids.luis);
    expect((await scim('GET', `/Users?filter=${encodeURIComponent('externalId eq "entra-marta"')}`)).json.Resources[0].id).toBe(ids.marta);
    expect((await scim('GET', `/Users?filter=${encodeURIComponent('emails[type eq "work"].value eq "marta@demo.com"')}`)).json.totalResults).toBe(1);
    expect((await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "nobody@demo.com"')}`)).json).toMatchObject({ totalResults: 0, Resources: [] });
    expect((await scim('GET', `/Users?filter=${encodeURIComponent('title co "x"')}`)).json).toMatchObject({ status: '400', scimType: 'invalidFilter' });
    const page = await scim('GET', '/Users?startIndex=2&count=1');
    expect(page.json).toMatchObject({ totalResults: 2, startIndex: 2, itemsPerPage: 1 });
    expect(page.json.Resources[0].id).toBe(ids.luis);
    expect((await scim('GET', '/Users/00000000-0000-0000-0000-000000000000')).status).toBe(404);
    expect((await scim('GET', '/Users/not-an-id')).status).toBe(404);
  });

  it('changes names and emails with PUT and PATCH', async () => {
    const put = await scim('PUT', `/Users/${ids.marta}`, user('marta@demo.com', { externalId: 'entra-marta', displayName: 'Marta Ruiz López' }));
    expect(put.json).toMatchObject({ displayName: 'Marta Ruiz López', active: true });
    // As Entra ID sends it: paths, with booleans as text.
    const entra = await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'Replace', path: 'name.familyName', value: 'Ruiz' }, { op: 'Replace', path: 'displayName', value: 'Marta Ruiz' }));
    expect(entra.json.displayName).toBe('Marta Ruiz');
    const email = await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', path: 'emails[type eq "work"].value', value: 'marta.ruiz@demo.com' }));
    expect(email.json.emails[0].value).toBe('marta.ruiz@demo.com');
    expect((await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', path: 'emails[type eq "work"].value', value: 'marta@elsewhere.com' }))).json.status).toBe('400');
    expect((await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', path: 'userName', value: 'LUIS.UPN@corp.demo.com' }))).json.status).toBe('409');
    expect((await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', path: 'emails[type eq "work"].value', value: 'luis@demo.com' }))).json.status).toBe('409');
    // A new userName (Entra's UPN) leaves the email she has alone.
    const upn = await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', path: 'userName', value: 'marta.upn@corp.demo.com' }));
    expect([upn.json.userName, upn.json.emails[0].value]).toEqual(['marta.upn@corp.demo.com', 'marta.ruiz@demo.com']);
    expect((await scim('PATCH', `/Users/${ids.marta}`, { Operations: 'nope' })).json).toMatchObject({ status: '400', scimType: 'invalidSyntax' });
    // Attributes the platform does not keep are left alone.
    expect((await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'add', path: 'title', value: 'Analyst' }))).status).toBe(200);
  });
});

describe('groups', () => {
  it('give teams and roles with the single sign-on’s rules', async () => {
    const sales = await scim('POST', '/Groups', { displayName: 'Sales Spain', members: [{ value: ids.marta }, { value: ids.luis }, { value: '00000000-0000-0000-0000-000000000000' }] });
    expect(sales.status).toBe(201);
    ids.sales = sales.json.id;
    // Unknown members are left out.
    expect(sales.json.members.map((m: { value: string }) => m.value).sort()).toEqual([ids.luis, ids.marta].sort());
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:editor:sso']);
    // She has no password, and needs none: she signs in with the provider.
    const team = await admin.req('GET', '/api/admin/teams/demo/spain');
    expect(team.json.members.find((m: { email: string }) => m.email === 'marta.ruiz@demo.com')).toMatchObject({ role: 'editor', active: true, sso: true });
    // What an admin set stays as it is.
    expect(await teamsOf('luis@demo.com')).toEqual(['spain:viewer:admin']);

    const colombia = await scim('POST', '/Groups', { displayName: 'Colombia', externalId: '7f1c0a52-colombia', members: [] });
    ids.colombia = colombia.json.id;
    await scim('PATCH', `/Groups/${ids.colombia}`, patch({ op: 'Add', path: 'members', value: [{ value: ids.marta }] }));
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['colombia:viewer:sso', 'spain:editor:sso']);
    expect((await scim('GET', `/Users/${ids.marta}`)).json.groups.map((g: { display: string }) => g.display)).toEqual(['Colombia', 'Sales Spain']);

    expect((await scim('POST', '/Groups', { displayName: 'Sales Spain' })).json).toMatchObject({ status: '409', scimType: 'uniqueness' });
    expect((await scim('POST', '/Groups', { members: [] })).json.status).toBe('400');
  });

  it('follow the directory’s changes: members leave, groups are renamed and deleted', async () => {
    // Okta removes one member by a filter in the path.
    await scim('PATCH', `/Groups/${ids.colombia}`, patch({ op: 'remove', path: `members[value eq "${ids.marta}"]` }));
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:editor:sso']);
    // Renamed to a group a rule gives lead for: her role follows.
    await scim('PATCH', `/Groups/${ids.sales}`, patch({ op: 'replace', value: { id: ids.sales, displayName: 'Spain leads' } }));
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:lead:sso']);
    await scim('PATCH', `/Groups/${ids.sales}`, patch({ op: 'replace', path: 'displayName', value: 'Sales Spain' }));
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:editor:sso']);

    const list = await scim('GET', `/Groups?filter=${encodeURIComponent('displayName eq "sales spain"')}&excludedAttributes=members`);
    expect(list.json.totalResults).toBe(1);
    expect(list.json.Resources[0]).not.toHaveProperty('members');
    expect((await scim('GET', `/Groups/${ids.sales}`)).json.members).toHaveLength(2);

    const temp = await scim('POST', '/Groups', { displayName: 'Spain leads', members: [{ value: ids.marta }] });
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:lead:sso']);
    expect((await scim('DELETE', `/Groups/${temp.json.id}`)).status).toBe(204);
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:editor:sso']);
    expect((await scim('GET', `/Groups/${temp.json.id}`)).status).toBe(404);

    // PUT replaces the members.
    const put = await scim('PUT', `/Groups/${ids.colombia}`, { displayName: 'Colombia', members: [{ value: ids.marta }] });
    expect(put.json.members).toHaveLength(1);
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['colombia:viewer:sso', 'spain:editor:sso']);
  });
});

describe('deactivating someone', () => {
  it('ends their access at once: teams, admin role, sessions, tokens, password', async () => {
    const signedIn = await signIn('luis@demo.com');
    expect(signedIn.status).toBe(200);
    expect(await authenticate(world.db, world.tokens.luisSpain)).not.toBeNull();
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'luis@demo.com' });

    // As Entra ID sends it.
    const r = await scim('PATCH', `/Users/${ids.luis}`, patch({ op: 'Replace', path: 'active', value: 'False' }));
    expect(r.json.active).toBe(false);
    expect(await teamsOf('luis@demo.com')).toEqual([]);
    expect((await signedIn.browser.req('GET', '/api/me')).status).toBe(401);
    expect(await authenticate(world.db, world.tokens.luisSpain)).toBeNull();
    expect((await world.db.query("SELECT 1 FROM organization_admins a JOIN users u ON u.id = a.user_id WHERE u.email = 'luis@demo.com'")).length).toBe(0);
    expect((await signIn('luis@demo.com')).status).not.toBe(200);

    const log = await admin.req('GET', '/api/admin/orgs/demo/audit');
    expect(log.json.entries.find((e: { action: string }) => e.action === 'scim.deactivate')).toMatchObject({ target: 'luis@demo.com', actor: null, details: { teams: ['demo/spain'] } });
    expect((await listPeople(world.db)).find((p) => p.email === 'luis@demo.com')).toMatchObject({ deactivated: true, teams: [] });
    expect((await admin.req('GET', '/api/admin/orgs/demo')).json.scim.people).toEqual({ active: 1, inactive: 1 });
  });

  it('takes a team’s last lead out too, and gives back their teams when activated again', async () => {
    // Marta is Colombia's only lead: as Okta deactivates, with a value and no path.
    await setMember(world.db, { team: 'demo/colombia', email: 'marta.ruiz@demo.com', role: 'lead' });
    expect((await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', value: { active: false } }))).json.active).toBe(false);
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual([]);

    expect((await scim('PATCH', `/Users/${ids.marta}`, patch({ op: 'replace', value: { active: true } }))).json.active).toBe(true);
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['colombia:viewer:sso', 'spain:editor:sso']);
    const log = await admin.req('GET', '/api/admin/orgs/demo/audit');
    expect(log.json.entries[0]).toMatchObject({ action: 'scim.reactivate', target: 'marta.ruiz@demo.com' });
  });

  it('deleting someone does the same, and the directory may create them again', async () => {
    expect((await scim('DELETE', `/Users/${ids.marta}`)).status).toBe(204);
    expect((await scim('GET', `/Users/${ids.marta}`)).status).toBe(404);
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual([]);
    expect((await scim('GET', `/Groups/${ids.sales}`)).json.members.map((m: { value: string }) => m.value)).toEqual([ids.luis]);
    // Still unable to sign in: the platform keeps that the directory let her go.
    expect((await world.db.query<{ active: boolean }>('SELECT active FROM scim_users WHERE user_id = $1', [ids.marta]))[0]!.active).toBe(false);

    const again = await scim('POST', '/Users', user('marta.ruiz@demo.com'));
    expect(again.status).toBe(201);
    expect(again.json.id).toBe(ids.marta);
    await scim('PATCH', `/Groups/${ids.sales}`, patch({ op: 'add', path: 'members', value: [{ value: ids.marta }] }));
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:editor:sso']);
  });
});

describe('boundaries', () => {
  it('a directory reaches only its own organization', async () => {
    const other = await admin.req('POST', '/api/admin/orgs/other/scim-token', {});
    expect(other.status).toBe(404);
    await addOrganizationAdmin(world.db, { organization: 'other', email: 'ana@demo.com' });
    const theirs = directory((await admin.req('POST', '/api/admin/orgs/other/scim-token', {})).json.token);
    expect((await theirs('GET', `/Users/${ids.marta}`)).status).toBe(404);
    expect((await theirs('GET', '/Users')).json.totalResults).toBe(0);
    expect((await theirs('PATCH', `/Groups/${ids.sales}`, patch({ op: 'replace', path: 'displayName', value: 'x' }))).status).toBe(404);
    expect((await theirs('DELETE', `/Users/${ids.marta}`)).status).toBe(404);
    // Without single sign-on of its own it creates no one.
    expect((await theirs('POST', '/Users', user('nuevo@demo.com'))).status).toBe(400);
  });

  it('a new token replaces the old one; without one the directory reaches nothing', async () => {
    const rotated = await admin.req('POST', '/api/admin/orgs/demo/scim-token', {});
    expect((await scim('GET', '/Users')).status).toBe(401);
    scim = directory(rotated.json.token);
    expect((await scim('GET', '/Users')).status).toBe(200);
    expect((await admin.req('DELETE', '/api/admin/orgs/demo/scim-token')).status).toBe(200);
    expect((await scim('GET', '/Users')).status).toBe(401);
    // The people it added stay as they are.
    expect(await teamsOf('marta.ruiz@demo.com')).toEqual(['spain:editor:sso']);
    const log = await admin.req('GET', '/api/admin/orgs/demo/audit');
    expect(log.json.entries[0]).toMatchObject({ action: 'org.scim_token_removed' });
  });

  it('refuses bodies that are too large or not JSON', async () => {
    const token = (await admin.req('POST', '/api/admin/orgs/demo/scim-token', {})).json.token;
    const res = await app.request(`${ORIGIN}/scim/v2/Users`, {
      method: 'POST',
      headers: { host: 'localhost', authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    expect((await directory(token)('POST', '/Users', { userName: 'x'.repeat(1_100_000) })).status).toBe(413);
  });
});
