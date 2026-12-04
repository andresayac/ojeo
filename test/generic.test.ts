import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { todayIn } from '../src/shared/template.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** Settings that depend on the business, not on the platform: currency and how periods compare. */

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

let ana = '';

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, who).saveDataset(DATASET);
  await new Dashboards(world.services, who).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
  ana = await signIn('ana@demo.com');
});

afterAll(async () => {
  await world?.db.close();
});

describe('currency', () => {
  it('is the installation\'s until a team lead sets the team\'s', async () => {
    const before = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(before.json).toMatchObject({
      region: { currency: null, time_zone: null, locale: null },
      region_defaults: { currency: 'USD', time_zone: 'Europe/Madrid', locale: 'en-US' },
    });
    expect((await req('GET', '/api/dashboards/sales', undefined, ana)).json.currency).toBe('USD');

    expect(await req('PUT', '/api/admin/teams/demo/spain/region', { currency: 'euro' }, ana)).toMatchObject({ status: 400, json: { code: 'team.currency_invalid' } });
    expect(await req('PUT', '/api/admin/teams/demo/spain/region', { currency: 'eur' }, ana)).toMatchObject({
      status: 200,
      json: { currency: 'EUR', time_zone: null, locale: null },
    });
    const luis = await signIn('luis@demo.com');
    expect((await req('PUT', '/api/admin/teams/demo/spain/region', { currency: 'GBP' }, luis)).status).toBe(404);

    expect((await req('GET', '/api/dashboards/sales', undefined, ana)).json.currency).toBe('EUR');
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    expect((await new Workspace(world.services, who).info()).currency).toBe('EUR');
    // Another team keeps the installation's.
    const eva = (await authenticate(world.db, world.tokens.evaColombia))!;
    expect((await new Workspace(world.services, eva).info()).currency).toBe('USD');
    const log = await req('GET', '/api/admin/teams/demo/spain/audit', undefined, ana);
    expect(log.json.entries[0]).toMatchObject({ action: 'team.region', details: { currency: 'eur' } });
  });

  it('can be set by a dashboard for its own money figures', async () => {
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    const boards = new Dashboards(world.services, who);
    await boards.save({ name: 'pesos', doc: { ...sampleDashboard(), currency: 'COP' }, source: 'mcp' });
    expect((await req('GET', '/api/dashboards/pesos?version=draft', undefined, ana)).json.currency).toBe('COP');
    await expect(boards.save({ name: 'bad', doc: { ...sampleDashboard(), currency: 'cop' }, source: 'mcp' })).rejects.toThrow(/ISO 4217/);
    // Back to the team's currency.
    expect(await req('PUT', '/api/admin/teams/demo/spain/region', { currency: '' }, ana)).toMatchObject({ status: 200, json: { currency: null } });
    expect((await req('GET', '/api/dashboards/sales', undefined, ana)).json.currency).toBe('USD');
  });
});

describe('comparing periods', () => {
  it('gives the earlier period the filter asks for', async () => {
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    const doc = sampleDashboard();
    await new Dashboards(world.services, who).save({
      name: 'monthly',
      doc: { ...doc, filters: [{ name: 'period', type: 'date_range', label: 'Period', default: 'last_30_days', compare: 'month' }] },
      source: 'mcp',
    });
    const q = '?version=draft&period=custom&period.from=2026-11-01&period.to=2026-11-22';
    const monthly = await req('GET', `/api/dashboards/monthly/data${q}`, undefined, ana);
    expect(monthly.json.filters.period).toMatchObject({ from: '2026-11-01', to: '2026-11-22', previous_from: '2026-10-01', previous_to: '2026-10-22' });
    // Without "compare", as before: the same weekday, whole weeks earlier.
    const weekly = await req('GET', `/api/dashboards/sales/data${q}`, undefined, ana);
    expect(weekly.json.filters.period).toMatchObject({ previous_from: '2026-10-04', previous_to: '2026-10-25' });
    await expect(
      new Dashboards(world.services, who).save({
        name: 'bad',
        doc: { ...doc, filters: [{ name: 'period', type: 'date_range', compare: 'quarter' }] },
        source: 'mcp',
      }),
    ).rejects.toThrow(/compare/);
  });
});

describe('where a team works', () => {
  it('sets its "today" and how its numbers and dates read', async () => {
    expect(await req('PUT', '/api/admin/teams/demo/spain/region', { time_zone: 'Mars/Olympus' }, ana)).toMatchObject({ status: 400, json: { code: 'team.time_zone_invalid' } });
    expect(await req('PUT', '/api/admin/teams/demo/spain/region', { locale: 'not a locale!' }, ana)).toMatchObject({ status: 400, json: { code: 'team.locale_invalid' } });
    // A time zone far from the installation's, where the date is often another one.
    const r = await req('PUT', '/api/admin/teams/demo/spain/region', { time_zone: 'Pacific/Kiritimati', locale: 'es-co', currency: 'COP' }, ana);
    expect(r).toMatchObject({ status: 200, json: { currency: 'COP', time_zone: 'Pacific/Kiritimati', locale: 'es-CO' } });
    const dash = await req('GET', '/api/dashboards/sales', undefined, ana);
    expect(dash.json).toMatchObject({ locale: 'es-CO', currency: 'COP' });
    const data = await req('GET', '/api/dashboards/sales/data?period=today', undefined, ana);
    expect(data.json.filters.period.from).toBe(todayIn('Pacific/Kiritimati'));
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    expect(await new Workspace(world.services, who).info()).toMatchObject({ currency: 'COP', time_zone: 'Pacific/Kiritimati', locale: 'es-CO' });
    // Another team keeps the installation's.
    const eva = (await authenticate(world.db, world.tokens.evaColombia))!;
    expect(await new Workspace(world.services, eva).info()).toMatchObject({ time_zone: 'Europe/Madrid' });
    await req('PUT', '/api/admin/teams/demo/spain/region', {}, ana);
  });
});
