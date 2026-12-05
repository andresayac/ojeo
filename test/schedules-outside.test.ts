import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addOrganizationAdmin } from '../src/access.js';
import { createToken, createUser, setMember } from '../src/admin.js';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import type { Mailer, MailMessage } from '../src/mail.js';
import { deliveryMail } from '../src/schedules/mail.js';
import { runDueSchedules, Schedules } from '../src/schedules/service.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * Deliveries to people outside the team: only in the email domains the
 * organization approves, never around a dashboard's access inside the team,
 * without the button that needs an account, and with a link that stops them.
 *
 * Team demo/spain: Ana (lead), Luis (viewer) and Marta (editor). Eva is in demo/colombia.
 */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
const who: Record<string, Principal> = {};
const outbox: MailMessage[] = [];
const mailer: Mailer = { send: async (m) => void outbox.push(m) };
const schedules = (name: string) => new Schedules(world.services, who[name]!, mailer);
const at = (iso: string | null) => new Date(new Date(iso!).getTime() + 60_000);
const approve = (domains: string[]) => world.db.query("UPDATE organizations SET delivery_domains = $1 WHERE slug = 'demo'", [domains]);
const keys = async (id: string) =>
  Object.fromEntries(
    (
      await world.db.query<{ email: string; token: string }>(
        `SELECT u.email, r.token FROM dashboard_schedule_recipients r JOIN users u ON u.id = r.user_id WHERE r.schedule_id = $1
         UNION ALL SELECT email, token FROM dashboard_schedule_guests WHERE schedule_id = $1`,
        [id],
      )
    ).map((k) => [k.email, k.token]),
  );

const req = async (method: string, path: string, body: unknown, cookie: string, headers: Record<string, string> = {}) => {
  const raw = typeof body === 'string';
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      host: 'localhost',
      ...(cookie ? { cookie } : {}),
      ...(method !== 'GET' ? { origin: ORIGIN } : {}),
      ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {}),
  });
  const set = res.headers.get('set-cookie');
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers, cookie: set ? set.split(';')[0]! : cookie };
};

const weekly = { frequency: 'weekly', weekday: 1, hour: 8, filters: { period: 'last_7_days' }, attach_csv: true };
let id = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US', mailer }).app as unknown as Hono;
  await createUser(world.db, { email: 'marta@demo.com', name: 'Marta' });
  await setMember(world.db, { team: 'demo/spain', email: 'marta@demo.com', role: 'editor' });
  for (const [key, email] of [
    ['ana', 'ana@demo.com'],
    ['marta', 'marta@demo.com'],
  ] as const) {
    who[key] = (await authenticate(world.db, (await createToken(world.db, { team: 'demo/spain', email })).token))!;
  }
  await new Workspace(world.services, who['ana']!).saveDataset(DATASET);
  const boards = new Dashboards(world.services, who['marta']!);
  await boards.publish('sales', 'team', (await boards.save({ name: 'sales', doc: sampleDashboard(), source: 'web' })).version);
  await boards.publish('secret', 'private', (await boards.save({ name: 'secret', doc: sampleDashboard(), source: 'web' })).version);
});
afterAll(async () => {
  await world?.db.close();
});

describe('addresses outside the team', () => {
  it('go only to domains the organization approves, never around a dashboard’s access in the team', async () => {
    const page = await schedules('marta').forDashboard('sales');
    expect(page.outside_domains).toEqual([]);
    await expect(schedules('marta').create('sales', { ...weekly, recipients: ['ana@demo.com', 'bea@partner.com'] })).rejects.toThrow(
      /outside the team: bea@partner.com\. Your organization sends deliveries to members only/,
    );
    await approve(['partner.com']);
    expect((await schedules('marta').forDashboard('sales')).outside_domains).toEqual(['partner.com']);
    await expect(schedules('marta').create('sales', { ...weekly, recipients: ['carl@other.com', 'bea@partner.com'] })).rejects.toThrow(
      /does not approve: carl@other.com\. Approved: partner.com/,
    );
    // A domain covers its own addresses, not its subdomains'.
    await expect(schedules('marta').create('sales', { ...weekly, recipients: ['dan@eu.partner.com'] })).rejects.toThrow(/does not approve: dan@eu.partner.com/);
    await expect(schedules('marta').create('sales', { ...weekly, recipients: ['not-an-address', 'bea@partner.com'] })).rejects.toThrow(/not email addresses: not-an-address/);
    const many = Array.from({ length: 21 }, (_, i) => `p${i}@partner.com`);
    await expect(schedules('marta').create('sales', { ...weekly, recipients: many })).rejects.toThrow(/at most 20 addresses outside the team/);

    // Even with the team's own domain approved, a member who cannot see the dashboard does not get it.
    await approve(['demo.com', 'partner.com']);
    await expect(schedules('marta').create('secret', { ...weekly, recipients: ['luis@demo.com'] })).rejects.toThrow(/cannot see the published dashboard.*luis@demo.com/);
    // Someone of another team of the organization is outside this one.
    const other = await schedules('marta').create('sales', { ...weekly, recipients: ['eva@demo.com'] });
    expect(other).toMatchObject({ recipients: [], outside: [{ email: 'eva@demo.com', allowed: true }] });
    await schedules('marta').remove(other.id);
    await approve(['partner.com']);
  });

  it('are kept by address, and each person keeps their link to stop it while they stay', async () => {
    const s = await schedules('marta').create('sales', { ...weekly, recipients: ['ana@demo.com', ' Bea@Partner.com '] });
    id = s.id;
    expect(s.recipients.map((r) => r.email)).toEqual(['ana@demo.com']);
    expect(s.outside).toEqual([{ email: 'bea@partner.com', allowed: true }]);
    const before = await keys(id);
    expect(Object.keys(before).sort()).toEqual(['ana@demo.com', 'bea@partner.com']);
    for (const key of Object.values(before)) expect(key).toMatch(/^[\w-]{32}$/);
    await schedules('marta').update(id, { hour: 9, recipients: ['ana@demo.com', 'bea@partner.com', 'cleo@partner.com'] });
    const after = await keys(id);
    expect(after['ana@demo.com']).toBe(before['ana@demo.com']);
    expect(after['bea@partner.com']).toBe(before['bea@partner.com']);
    expect(after['cleo@partner.com']).toMatch(/^[\w-]{32}$/);
    const changed = await schedules('marta').update(id, { recipients: ['ana@demo.com', 'bea@partner.com'] });
    expect(changed.outside.map((o) => o.email)).toEqual(['bea@partner.com']);
  });

  it('get the figures and the files without the button that needs an account; everyone gets a link to stop it', async () => {
    const [s] = (await schedules('marta').forDashboard('sales')).schedules;
    outbox.length = 0;
    expect(await runDueSchedules(world.services, mailer, at(s!.next_run_at))).toEqual({ sent: 1, failed: 0 });
    const key = await keys(id);
    const bea = outbox.find((m) => m.to === 'bea@partner.com')!;
    const ana = outbox.find((m) => m.to === 'ana@demo.com')!;
    expect(bea.text).toContain('Sales: 210');
    expect(bea.attachments!.map((a) => a.contentType)).toEqual(['text/csv; charset=utf-8']);
    expect(bea.text).not.toContain('Open the dashboard');
    expect(bea.html).not.toContain('/d/sales');
    expect(bea.text).toContain('Every Monday at 09:00 (Europe/Madrid), because Marta (Spain) added you to this delivery.');
    const stop = `http://127.0.0.1:4000/unsubscribe/${key['bea@partner.com']}`;
    expect(bea.text).toContain(`Stop receiving it: ${stop}`);
    expect(bea.html).toContain(`href="${stop}"`);
    expect(bea.headers).toEqual({ 'List-Unsubscribe': `<${stop}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    expect(ana.text).toContain('Open the dashboard: http://127.0.0.1:4000/d/sales?period=last_7_days');
    expect(ana.text).toContain(`Stop receiving it: http://127.0.0.1:4000/unsubscribe/${key['ana@demo.com']}`);
  });

  it('are skipped while their domain is not approved, and kept', async () => {
    await approve(['other.org']);
    const [s] = (await schedules('marta').forDashboard('sales')).schedules;
    expect(s!.outside).toEqual([{ email: 'bea@partner.com', allowed: false }]);
    outbox.length = 0;
    expect(await runDueSchedules(world.services, mailer, at(s!.next_run_at))).toEqual({ sent: 1, failed: 0 });
    expect(outbox.map((m) => m.to)).toEqual(['ana@demo.com']);
    await approve(['partner.com']);
  });

  it('that join the team since go by the dashboard’s access in it', async () => {
    // Marta's private dashboard, to an address outside whose owner then joins the team as a viewer.
    const s = await schedules('marta').create('secret', { ...weekly, recipients: ['marta@demo.com', 'yan@partner.com'] });
    await createUser(world.db, { email: 'yan@partner.com', name: 'Yan' });
    await setMember(world.db, { team: 'demo/spain', email: 'yan@partner.com', role: 'viewer' });
    outbox.length = 0;
    expect(await runDueSchedules(world.services, mailer, at(s.next_run_at))).toEqual({ sent: 1, failed: 0 });
    expect(outbox.map((m) => m.to)).toEqual(['marta@demo.com']);
    await schedules('marta').remove(s.id);
  });
});

describe('the link to stop it', () => {
  it('asks first, stops it with the button, and says so in the team’s log', async () => {
    const key = (await keys(id))['bea@partner.com']!;
    const asked = await req('GET', `/unsubscribe/${key}`, undefined, '');
    expect(asked.status).toBe(200);
    expect(asked.text).toContain('Stop receiving “Sales”?');
    expect(asked.text).toContain('bea@partner.com gets “Sales” by email, every Monday at 09:00 (Europe/Madrid). Marta (Spain) scheduled it.');
    expect(asked.text).toContain('<form method="post">');
    expect(asked.headers.get('referrer-policy')).toBe('no-referrer');
    expect(asked.headers.get('content-security-policy')).toContain("default-src 'none'");
    // Opening it changes nothing.
    expect((await keys(id))['bea@partner.com']).toBe(key);

    const stopped = await req('POST', `/unsubscribe/${key}`, undefined, '');
    expect(stopped.status).toBe(200);
    expect(stopped.text).toContain('bea@partner.com will not get “Sales” by email any more.');
    expect(Object.keys(await keys(id))).toEqual(['ana@demo.com']);
    const log = await world.db.query<{ action: string; target: string; details: Record<string, unknown> }>(
      "SELECT action, target, details FROM audit_log WHERE action = 'schedule.unsubscribe'",
    );
    expect(log).toEqual([{ action: 'schedule.unsubscribe', target: 'sales', details: { email: 'bea@partner.com', outside: true } }]);

    expect((await req('POST', `/unsubscribe/${key}`, undefined, '')).status).toBe(404);
    expect((await req('GET', `/unsubscribe/${key}`, undefined, '')).text).toContain('This link no longer works');
    expect((await req('GET', '/unsubscribe/x', undefined, '')).status).toBe(404);
  });

  it('works with one click from the mail program, for members too', async () => {
    const key = (await keys(id))['ana@demo.com']!;
    const res = await req('POST', `/unsubscribe/${key}`, 'List-Unsubscribe=One-Click', '', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(res.status).toBe(200);
    expect(await keys(id)).toEqual({});
  });
});

describe('the approved domains', () => {
  it('are set by an organization admin, written as people write them', async () => {
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
    const cookie = (await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD }, '')).cookie;
    expect(await req('PUT', '/api/admin/orgs/demo/delivery-domains', { domains: ['partner.com', 'not a domain'] }, cookie)).toMatchObject({
      status: 400,
      json: { code: 'org.bad_domain', params: { p1: 'not a domain' } },
    });
    expect(await req('PUT', '/api/admin/orgs/demo/delivery-domains', { domains: ' @Partner.com, client.org;partner.com ' }, cookie)).toMatchObject({
      status: 200,
      json: { domains: ['client.org', 'partner.com'] },
    });
    expect((await req('GET', '/api/admin/orgs/demo', undefined, cookie)).json).toMatchObject({ delivery_domains: ['client.org', 'partner.com'], outside_recipients: 0 });
    const log = await req('GET', '/api/admin/orgs/demo/audit', undefined, cookie);
    expect(log.json.entries.map((e: { action: string }) => e.action)).toContain('org.delivery_domains');
  });
});

describe('the email of someone outside the team', () => {
  it('reads in Spanish, saying who added them, with the link to stop it', () => {
    const mail = deliveryMail(
      {
        to: 'bea@partner.com',
        title: 'Ventas',
        team: 'España',
        url: 'http://x/d/ventas',
        periods: [],
        figures: [],
        loadedAt: new Date('2026-12-01T07:00:00Z'),
        scheduledBy: 'Ana',
        when: { frequency: 'daily', weekday: null, month_day: null, hour: 8 },
        timeZone: 'Europe/Madrid',
        failedSources: 1,
        attachments: [],
        test: false,
        outside: true,
        stopUrl: 'http://x/unsubscribe/abc',
      },
      { locale: 'es-ES', timeZone: 'Europe/Madrid' },
    );
    expect(mail.text).toContain('Todos los días a las 08:00 (Europe/Madrid), porque Ana (España) te añadió a este envío.');
    expect(mail.text).toContain('Dejar de recibirlo: http://x/unsubscribe/abc');
    expect(mail.text).toContain('Este tablero no tiene cifras clave que mostrar aquí.');
    expect(mail.text).toContain('Una fuente de datos no se pudo leer.');
    expect(mail.text).not.toContain('Abrir el tablero');
    expect(mail.text).not.toContain('Ábrelo');
  });
});
