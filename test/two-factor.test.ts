import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addOrganizationAdmin, createInvitation } from '../src/access.js';
import { createApp } from '../src/app.js';
import { findTeam } from '../src/admin.js';
import { base32, codeAt, fromBase32, matchCode, otpauthUri, qrSvg, stepOf } from '../src/two-factor.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * Two-step sign-in: codes from an authenticator app (RFC 6238) after the
 * password, recovery codes, and organizations that require it.
 *
 * Team demo/spain: Ana (lead, organization admin), Luis (viewer).
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;

class Browser {
  cookie = '';
  async req(method: string, path: string, body?: unknown) {
    const res = await app.request(`${ORIGIN}${path}`, {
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
    return { status: res.status, json };
  }
  login(email: string, password = PASSWORD) {
    return this.req('POST', '/api/auth/login', { email, password });
  }
}

/** The code an app shows for a secret, now or some steps later. */
const code = (secret: string, ahead = 0) => codeAt(fromBase32(secret), stepOf(Date.now()) + ahead);
/** The code that turned it on: never good again, even when the next test runs in another 30 seconds. */
let enrolledWith = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
});
afterAll(async () => {
  await world?.db.close();
});

describe('codes', () => {
  it('are those of RFC 6238 (SHA-1), six digits', () => {
    const secret = Buffer.from('12345678901234567890');
    expect(codeAt(secret, stepOf(59_000))).toBe('287082');
    expect(codeAt(secret, stepOf(1_111_111_109_000))).toBe('081804');
    expect(codeAt(secret, stepOf(1_234_567_890_000))).toBe('005924');
    expect(codeAt(secret, stepOf(2_000_000_000_000))).toBe('279037');
  });

  it('read secrets in base32, as apps do', () => {
    expect(base32(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(fromBase32('mzxw 6ytb oi').toString()).toBe('foobar');
    const random = Buffer.from('two-step sign-in secret');
    expect(fromBase32(base32(random)).equals(random)).toBe(true);
  });

  it('match a step near now, once, and nothing else', () => {
    const secret = Buffer.from('12345678901234567890');
    const now = 1_234_567_890_000;
    const step = stepOf(now);
    expect(matchCode(secret, '005924', now)).toBe(step);
    expect(matchCode(secret, ' 005 924 ', now)).toBe(step);
    // A step before or after, for a clock a little off; not two.
    expect(matchCode(secret, codeAt(secret, step - 1), now)).toBe(step - 1);
    expect(matchCode(secret, codeAt(secret, step + 1), now)).toBe(step + 1);
    expect(matchCode(secret, codeAt(secret, step + 2), now)).toBeNull();
    // Once used, a step and the ones before it are not taken again.
    expect(matchCode(secret, '005924', now, step)).toBeNull();
    expect(matchCode(secret, 'abcdef', now)).toBeNull();
  });

  it('are set up from a link an app reads, drawn as a QR code', () => {
    expect(otpauthUri('MZXW6YTBOI', 'ana@demo.com')).toBe('otpauth://totp/Dashboards%3Aana%40demo.com?secret=MZXW6YTBOI&issuer=Dashboards&algorithm=SHA1&digits=6&period=30');
    const svg = qrSvg('otpauth://totp/x?secret=MZXW6YTBOI');
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
    expect(svg).toContain('<path d="M');
  });
});

describe('a person turns it on', () => {
  const ana = new Browser();
  const elsewhere = new Browser();
  let secret = '';
  let recovery: string[] = [];

  it('signs in with the password alone while it is off', async () => {
    expect((await ana.login('ana@demo.com')).json).toEqual({ ok: true });
    expect((await elsewhere.login('ana@demo.com')).json).toEqual({ ok: true });
    expect((await ana.req('GET', '/api/me/two-factor')).json).toEqual({ enabled: false, enabled_at: null, required: false, recovery_left: 0 });
  });

  it('scans a secret, confirms it with a code, and gets ten recovery codes; other sessions close', async () => {
    const setup = await ana.req('POST', '/api/me/two-factor/setup', {});
    expect(setup.json).toMatchObject({ secret: expect.stringMatching(/^[A-Z2-7]{32}$/), uri: expect.stringContaining('otpauth://totp/'), qr_svg: expect.stringContaining('<svg') });
    secret = setup.json.secret;
    expect(await ana.req('POST', '/api/me/two-factor/confirm', { code: '000000' === code(secret) ? '111111' : '000000' })).toMatchObject({
      status: 400,
      json: { code: 'two_factor.wrong_code' },
    });
    enrolledWith = code(secret);
    const confirmed = await ana.req('POST', '/api/me/two-factor/confirm', { code: enrolledWith });
    expect(confirmed.status).toBe(200);
    recovery = confirmed.json.recovery_codes;
    expect(recovery).toHaveLength(10);
    expect(recovery.every((c: string) => /^[a-z2-7]{4}-[a-z2-7]{4}$/.test(c))).toBe(true);
    expect((await ana.req('GET', '/api/me/two-factor')).json).toMatchObject({ enabled: true, recovery_left: 10 });
    // This session goes on; the other browser signs in again, with a code.
    expect((await ana.req('GET', '/api/me')).status).toBe(200);
    expect((await elsewhere.req('GET', '/api/me')).status).toBe(401);
    expect((await ana.req('POST', '/api/me/two-factor/setup', {})).json.code).toBe('two_factor.on');
    const logged = await world.db.query<{ action: string }>("SELECT action FROM audit_log WHERE action = 'two_factor.on'");
    expect(logged).toHaveLength(1);
  });

  it('then signs in with the password and a code, each code once', async () => {
    const b = new Browser();
    const first = await b.login('ana@demo.com');
    expect(first.json).toEqual({ two_factor: 'code', ticket: expect.any(String) });
    // No session yet.
    expect((await b.req('GET', '/api/me')).status).toBe(401);
    // The code used to turn it on does not work again.
    expect((await b.req('POST', '/api/auth/two-factor', { ticket: first.json.ticket, code: enrolledWith })).json.code).toBe('two_factor.wrong_code');
    expect((await b.req('POST', '/api/auth/two-factor', { ticket: first.json.ticket, code: code(secret, 1) })).json).toEqual({ ok: true });
    expect((await b.req('GET', '/api/me')).status).toBe(200);
    // A ticket signs in once.
    expect((await b.req('POST', '/api/auth/two-factor', { ticket: first.json.ticket, code: recovery[0] })).json.code).toBe('two_factor.ticket');
  });

  it('or with a recovery code, which works once', async () => {
    const b = new Browser();
    const { ticket } = (await b.login('ana@demo.com')).json;
    expect((await b.req('POST', '/api/auth/two-factor', { ticket, code: ` ${recovery[0]!.toUpperCase()} ` })).json).toEqual({ ok: true });
    const again = (await new Browser().login('ana@demo.com')).json.ticket;
    expect((await b.req('POST', '/api/auth/two-factor', { ticket: again, code: recovery[0] })).json.code).toBe('two_factor.wrong_code');
    expect((await ana.req('GET', '/api/me/two-factor')).json.recovery_left).toBe(9);
  });

  it('refuses a ticket after five wrong codes, or after five minutes', async () => {
    const b = new Browser();
    const { ticket } = (await b.login('ana@demo.com')).json;
    for (let i = 0; i < 5; i++) await b.req('POST', '/api/auth/two-factor', { ticket, code: '000000' });
    expect((await b.req('POST', '/api/auth/two-factor', { ticket, code: recovery[1] })).json.code).toBe('two_factor.ticket');
    const late = (await b.login('ana@demo.com')).json.ticket;
    await world.db.query("UPDATE sign_in_tickets SET created_at = now() - interval '6 minutes'");
    expect((await b.req('POST', '/api/auth/two-factor', { ticket: late, code: recovery[1] })).json.code).toBe('two_factor.ticket');
    expect((await b.req('GET', '/api/me')).status).toBe(401);
  });

  it('makes new recovery codes, and turns it off, each with a code', async () => {
    expect((await ana.req('POST', '/api/me/two-factor/recovery', { code: 'nope' })).json.code).toBe('two_factor.wrong_code');
    const renewed = await ana.req('POST', '/api/me/two-factor/recovery', { code: recovery[2] });
    expect(renewed.json.recovery_codes).toHaveLength(10);
    // The old ones no longer work.
    expect((await ana.req('POST', '/api/me/two-factor/off', { code: recovery[3] })).json.code).toBe('two_factor.wrong_code');
    expect((await ana.req('POST', '/api/me/two-factor/off', { code: renewed.json.recovery_codes[0] })).json).toEqual({ ok: true });
    expect((await ana.req('GET', '/api/me/two-factor')).json).toMatchObject({ enabled: false, recovery_left: 0 });
    expect((await new Browser().login('ana@demo.com')).json).toEqual({ ok: true });
  });
});

describe('an organization that requires it', () => {
  const ana = new Browser();
  const luis = new Browser();
  let secret = '';

  it('is set by an organization admin', async () => {
    await ana.login('ana@demo.com');
    expect((await luis.login('luis@demo.com')).json).toEqual({ ok: true });
    expect((await luis.req('PUT', '/api/admin/orgs/demo/two-factor', { required: true })).status).toBe(404);
    expect((await ana.req('PUT', '/api/admin/orgs/demo/two-factor', { required: true })).json).toEqual({ required: true });
    expect((await ana.req('GET', '/api/admin/orgs/demo')).json.require_two_factor).toBe(true);
    const logged = await world.db.query<{ details: Record<string, unknown> }>("SELECT details FROM audit_log WHERE action = 'org.two_factor'");
    expect(logged[0]!.details).toEqual({ required: true });
  });

  it('has its members set it up at their next sign-in before any session', async () => {
    const b = new Browser();
    const first = await b.login('luis@demo.com');
    expect(first.json).toEqual({ two_factor: 'enroll', ticket: expect.any(String) });
    // A code cannot be skipped to: there is none yet.
    expect((await b.req('POST', '/api/auth/two-factor', { ticket: first.json.ticket, code: '123456' })).json.code).toBe('two_factor.ticket');
    const again = (await b.login('luis@demo.com')).json.ticket;
    const setup = await b.req('POST', '/api/auth/two-factor/setup', { ticket: again });
    secret = setup.json.secret;
    expect((await b.req('GET', '/api/me')).status).toBe(401);
    const done = await b.req('POST', '/api/auth/two-factor/setup/confirm', { ticket: again, code: code(secret) });
    expect(done.json.recovery_codes).toHaveLength(10);
    expect((await b.req('GET', '/api/me')).status).toBe(200);
    // Required: it stays on.
    expect((await b.req('POST', '/api/me/two-factor/off', { code: done.json.recovery_codes[0] })).json.code).toBe('two_factor.required');
    expect((await b.req('GET', '/api/me/two-factor')).json).toMatchObject({ enabled: true, required: true });
  });

  it('lets an organization admin take it off a member who lost their phone', async () => {
    const team = await ana.req('GET', '/api/admin/teams/demo/spain');
    expect(team.json.members.find((m: { email: string }) => m.email === 'luis@demo.com').two_factor).toBe(true);
    expect((await luis.req('DELETE', '/api/admin/teams/demo/spain/members/ana@demo.com/two-factor')).status).toBe(404);
    expect((await ana.req('DELETE', '/api/admin/teams/demo/spain/members/luis@demo.com/two-factor')).json).toEqual({ ok: true });
    expect((await ana.req('GET', '/api/admin/teams/demo/spain')).json.members.find((m: { email: string }) => m.email === 'luis@demo.com').two_factor).toBe(false);
    const logged = await world.db.query<{ target: string }>("SELECT target FROM audit_log WHERE action = 'member.two_factor_reset'");
    expect(logged[0]!.target).toBe('luis@demo.com');
    // Still required: the next sign-in sets it up again.
    expect((await new Browser().login('luis@demo.com')).json.two_factor).toBe('enroll');
  });

  it('has people who join it by invitation set it up before their first session', async () => {
    const team = (await findTeam(world.db, 'demo/spain'))!;
    const ana = await world.db.query<{ id: string }>("SELECT id FROM users WHERE email = 'ana@demo.com'");
    const { token } = await createInvitation(world.db, { email: 'nora@demo.com', invitedBy: ana[0]!.id, target: { kind: 'team', teamId: team.id, role: 'viewer' } });
    const b = new Browser();
    const joined = await b.req('POST', `/api/invitations/${token}/accept`, { name: 'Nora', password: 'a long enough password' });
    expect(joined.json).toEqual({ two_factor: 'enroll', ticket: expect.any(String) });
    expect((await b.req('GET', '/api/me')).status).toBe(401);
  });

  it('asks nothing more once it no longer requires it', async () => {
    expect((await ana.req('PUT', '/api/admin/orgs/demo/two-factor', { required: false })).json).toEqual({ required: false });
    expect((await new Browser().login('luis@demo.com')).json).toEqual({ ok: true });
  });
});
