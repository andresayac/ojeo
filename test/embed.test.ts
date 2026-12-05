import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { parseSite } from '../src/shares.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * A dashboard embedded in another site: a share link that names the sites
 * whose pages may show it in a frame, and a signed link whose every view
 * comes with a token the site's server signs, which may fix filters.
 *
 * The fake database answers every query with campaign_0 to campaign_6.
 */

const ORIGIN = 'http://localhost';
const SITE = 'https://intranet.example.com';
let world: World;
let app: Hono;
let ana = '';

const req = async (method: string, path: string, body?: unknown, cookie = '', headers: Record<string, string> = {}) => {
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      host: 'localhost',
      ...(cookie ? { cookie } : {}),
      ...(method !== 'GET' ? { origin: ORIGIN } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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
const tokenOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);
const ancestors = (csp: string | null) => /frame-ancestors ([^;]*)/.exec(csp ?? '')?.[1];

/** A token as a site's server signs it: the filters it fixes, for ten minutes unless said otherwise. */
const sign = (secret: string, params: Record<string, unknown>, expires: string | number = '10m') =>
  new SignJWT({ params }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime(expires).sign(new TextEncoder().encode(secret));

const page = {
  title: 'Sales',
  filters: [
    { name: 'country', type: 'list', label: 'Country', options: { data: 'countries', column: 'campaign' } },
    // Its choices follow the country.
    { name: 'city', type: 'list', label: 'City', options: { data: 'cities', column: 'campaign' } },
  ],
  data: {
    countries: { dataset: 'by_country' },
    cities: { dataset: 'by_city', params: { countries: '{{filters.country}}' } },
    sales: { dataset: 'by_city', params: { countries: '{{filters.country}}', cities: '{{filters.city}}' } },
  },
  html: '<section data-block="A"><pt-table data="sales"></pt-table></section>',
};

let plain = '';
let embedded = '';
let signed = { token: '', secret: '', prefix: '' };

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  const ws = new Workspace(world.services, who);
  await ws.saveDataset({ name: 'by_country', sql: 'SELECT campaign, count() AS sales FROM orders WHERE empty({countries:Array(String)}) OR campaign IN {countries:Array(String)} GROUP BY campaign', parameters: [{ name: 'countries', type: 'string[]', default: [] }] });
  await ws.saveDataset({
    name: 'by_city',
    sql: 'SELECT campaign, count() AS sales FROM orders WHERE (empty({countries:Array(String)}) OR campaign IN {countries:Array(String)}) AND (empty({cities:Array(String)}) OR campaign IN {cities:Array(String)}) GROUP BY campaign',
    parameters: [
      { name: 'countries', type: 'string[]', default: [] },
      { name: 'cities', type: 'string[]', default: [] },
    ],
  });
  const boards = new Dashboards(world.services, who);
  const saved = await boards.save({ name: 'sales', doc: page, source: 'mcp' });
  await boards.publish('sales', 'team', saved.version);
  ana = (await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD })).cookie;
  await req('POST', '/api/me/team', { team: 'demo/spain' }, ana);
});

afterAll(async () => {
  await world?.db.close();
});

describe('a site', () => {
  it('is an origin: https (http on this computer only), a host and maybe a port, no path', () => {
    expect(parseSite('https://intranet.example.com')).toBe(SITE);
    expect(parseSite(' https://Intranet.Example.com:8443/ ')).toBe('https://intranet.example.com:8443');
    expect(parseSite('https://*.example.com')).toBe('https://*.example.com');
    expect(parseSite('http://localhost:3000')).toBe('http://localhost:3000');
    for (const bad of [
      'http://intranet.example.com',
      'https://example.com/reports',
      'https://example.com?x=1',
      'https://example.com#top',
      '*',
      'https://*',
      'https://*.com',
      'http://*.example.com',
      'javascript:alert(1)',
      'https://user:pw@example.com',
      "https://a.com; script-src 'unsafe-inline'",
      'intranet.example.com',
    ]) {
      expect(parseSite(bad), bad).toBeNull();
    }
  });
});

describe('creating a link other sites show', () => {
  it('names the sites, and gives the code’s address once', async () => {
    plain = tokenOf((await req('POST', '/api/dashboards/sales/links', { expires_days: 30 }, ana)).json.url);
    expect(await req('POST', '/api/dashboards/sales/links', { expires_days: 30, embed: { sites: [] } }, ana)).toMatchObject({ status: 400, json: { code: 'share.embed_sites' } });
    expect(await req('POST', '/api/dashboards/sales/links', { expires_days: 30, embed: { sites: ['intranet.example.com', SITE] } }, ana)).toMatchObject({
      status: 400,
      json: { code: 'share.bad_site', error: expect.stringContaining('These are not sites: intranet.example.com.') },
    });
    const created = await req('POST', '/api/dashboards/sales/links', { expires_days: 30, embed: { sites: [`${SITE}/`, SITE] } }, ana);
    expect(created.json).toMatchObject({ embed_sites: [SITE], embed_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:4000\/embed\/sl_[\w-]{32}$/) });
    expect(created.json.secret).toBeUndefined();
    embedded = tokenOf(created.json.embed_url);
    const list = await req('GET', '/api/dashboards/sales/links', undefined, ana);
    expect(list.json.embed_base).toBe('http://127.0.0.1:4000/embed/');
    expect(list.json.links.find((l: { prefix: string }) => l.prefix === created.json.prefix)).toMatchObject({ embed_sites: [SITE], signed: false });
    // The activity log names the sites: the team's data goes to their pages.
    const logged = await world.db.query<{ details: Record<string, unknown> }>("SELECT details FROM audit_log WHERE action = 'share.create' ORDER BY id DESC LIMIT 1");
    expect(logged[0]!.details).toMatchObject({ embed_sites: [SITE], signed: false });
  });

  it('signed: a secret to sign each view with, shown once and kept sealed, and no password', async () => {
    expect(await req('POST', '/api/dashboards/sales/links', { expires_days: 0, password: 'a long password', embed: { sites: [SITE], signed: true } }, ana)).toMatchObject({
      status: 400,
      json: { code: 'share.signed_password' },
    });
    const created = await req('POST', '/api/dashboards/sales/links', { expires_days: 0, embed: { sites: [SITE], signed: true } }, ana);
    expect(created.json.secret).toMatch(/^[\w-]{43}$/);
    signed = { token: tokenOf(created.json.embed_url), secret: created.json.secret, prefix: created.json.prefix };
    const list = await req('GET', '/api/dashboards/sales/links', undefined, ana);
    expect(list.json.links.find((l: { prefix: string }) => l.prefix === signed.prefix)).toMatchObject({ signed: true });
    expect(list.text).not.toContain(signed.secret);
    const [row] = await world.db.query<{ embed_secret: string }>('SELECT embed_secret FROM share_links WHERE prefix = $1', [signed.prefix]);
    expect(row!.embed_secret.startsWith('v1:')).toBe(true);
    expect(row!.embed_secret).not.toContain(signed.secret);
  });
});

describe('where it may be shown', () => {
  it('its page only in the sites it names; any other link’s, in none', async () => {
    const page = await req('GET', `/embed/${embedded}`);
    expect(ancestors(page.headers.get('content-security-policy'))).toBe(SITE);
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(ancestors((await req('GET', `/embed/${plain}`)).headers.get('content-security-policy'))).toBe("'none'");
    expect(ancestors((await req('GET', '/embed/sl_nothing')).headers.get('content-security-policy'))).toBe("'none'");
    // The app's other pages are never shown in a frame.
    expect(ancestors((await req('GET', `/s/${embedded}`)).headers.get('content-security-policy'))).toBe("'none'");
  });

  it('the dashboard’s frame inside it, too, by the link’s start', async () => {
    const frame = await req('GET', `/frame?plugins=core&embed=${embedded.slice(0, 11)}`);
    expect(ancestors(frame.headers.get('content-security-policy'))).toBe(`'self' ${SITE}`);
    expect(ancestors((await req('GET', '/frame?plugins=core&embed=sl_xxxxxxxx')).headers.get('content-security-policy'))).toBe("'self'");
    expect(ancestors((await req('GET', '/frame?plugins=core')).headers.get('content-security-policy'))).toBe("'self'");
  });

  it('nowhere once the link is revoked', async () => {
    const created = await req('POST', '/api/dashboards/sales/links', { expires_days: 7, embed: { sites: ['https://old.example.com'] } }, ana);
    const token = tokenOf(created.json.embed_url);
    expect((await req('DELETE', `/api/dashboards/sales/links/${created.json.prefix}`, undefined, ana)).status).toBe(200);
    expect(ancestors((await req('GET', `/embed/${token}`)).headers.get('content-security-policy'))).toBe("'none'");
    expect(ancestors((await req('GET', `/frame?plugins=core&embed=${token.slice(0, 11)}`)).headers.get('content-security-policy'))).toBe("'self'");
  });
});

describe('a signed view', () => {
  const key = async (params: Record<string, unknown>, expires?: string | number) => ({ 'x-share-key': await sign(signed.secret, params, expires) });

  it('shows nothing without a token the site signed, nor with one wrong or expired', async () => {
    expect(await req('GET', `/api/shared/${signed.token}`)).toMatchObject({ status: 401, json: { code: 'share.token_needed', needs_token: true } });
    expect((await req('GET', `/api/shared/${signed.token}/data`)).status).toBe(401);
    const other = { 'x-share-key': await sign('another secret', { country: 'campaign_1' }) };
    expect((await req('GET', `/api/shared/${signed.token}`, undefined, '', other)).status).toBe(401);
    expect((await req('GET', `/api/shared/${signed.token}`, undefined, '', await key({}, Math.floor(Date.now() / 1000) - 60))).status).toBe(401);
    // Good for longer than a day: refused.
    expect((await req('GET', `/api/shared/${signed.token}`, undefined, '', await key({}, '2d'))).status).toBe(401);
    expect((await req('GET', `/api/shared/${signed.token}`, undefined, '', await key({ country: { name: 'x' } }))).status).toBe(401);
    const none = await new SignJWT({ params: {} }).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(signed.secret));
    expect((await req('GET', `/api/shared/${signed.token}`, undefined, '', { 'x-share-key': none })).status).toBe(401);
  });

  it('opens with a good token, and does not offer the filters it fixes', async () => {
    const opened = await req('GET', `/api/shared/${signed.token}`, undefined, '', await key({ country: 'campaign_1' }));
    expect(opened).toMatchObject({ status: 200, json: { title: 'Sales', fixed: ['country'] } });
    expect(await req('GET', `/api/shared/${signed.token}`, undefined, '', await key({ region: 'north' }))).toMatchObject({ status: 400, json: { code: 'share.token_filter' } });
  });

  it('reads the data with the fixed values, whatever the viewer asks, and gives out no list of everyone’s', async () => {
    world.calls.length = 0;
    const data = await req('GET', `/api/shared/${signed.token}/data?country=campaign_5&city=campaign_1`, undefined, '', await key({ country: 'campaign_1' }));
    expect(data.status).toBe(200);
    expect(data.json.filters).toMatchObject({ country: ['campaign_1'], city: ['campaign_1'] });
    expect(world.calls.map((c) => c.options.params?.['countries'])).not.toContainEqual(['campaign_5']);
    // The choices of the fixed filter would list every country: none.
    expect(data.json.data.countries).toEqual({ columns: [], rows: [], truncated: false });
    // A filter not fixed keeps its choices.
    expect(data.json.data.cities.rows.length).toBe(7);
    expect(await req('GET', `/api/shared/${signed.token}/csv/countries`, undefined, '', await key({ country: 'campaign_1' }))).toMatchObject({
      status: 404,
      json: { code: 'dashboard.no_source' },
    });
    world.calls.length = 0;
    const csv = await req('GET', `/api/shared/${signed.token}/csv/sales?country=campaign_5`, undefined, '', await key({ country: 'campaign_1' }));
    expect(csv.status).toBe(200);
    expect(world.calls.at(-1)?.options.params).toMatchObject({ countries: ['campaign_1'] });
  });

  it('refuses a fixed value its filter’s choices no longer have, rather than show every row', async () => {
    const gone = await req('GET', `/api/shared/${signed.token}/data`, undefined, '', await key({ country: 'campaign_1', city: 'gone' }));
    expect(gone).toMatchObject({ status: 403, json: { code: 'share.token_value' } });
    // The same value asked for by a viewer, not fixed, is only left out.
    const asked = await req('GET', `/api/shared/${signed.token}/data?city=gone`, undefined, '', await key({ country: 'campaign_1' }));
    expect(asked.json.filters.city).toEqual([]);
  });

  it('gives out nothing without its token, not even the code of the team’s components', async () => {
    expect((await req('GET', `/api/shared/${signed.token}/components.js`)).status).toBe(401);
  });
});

describe('a link other sites show, unsigned', () => {
  it('opens like any link: every filter the viewer’s', async () => {
    const opened = await req('GET', `/api/shared/${embedded}`);
    expect(opened.status).toBe(200);
    expect(opened.json.fixed).toBeUndefined();
    const data = await req('GET', `/api/shared/${embedded}/data?country=campaign_5`);
    expect(data.json.filters.country).toEqual(['campaign_5']);
  });
});
