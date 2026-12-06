import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { SecretBox } from '../src/crypto.js';
import { Dashboards } from '../src/dashboards/service.js';
import { sweep } from '../src/housekeeping.js';
import { buildMcpServer } from '../src/mcp.js';
import {
  cleanPath,
  htmlTitle,
  manifestOf,
  PAGE_LIMITS,
  pageCsp,
  pageSites,
  pageToken,
  readPage,
  readPageToken,
  withBridge,
} from '../src/pages.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, zip, type World } from './helpers.js';

/**
 * Pages made outside the platform: uploaded as a file, a folder or a zip,
 * published as a dashboard, served each in a sandbox of its own, closed until
 * a team lead allows them, and given their data like any dashboard.
 */

const file = (path: string, text: string) => ({ path, content: Buffer.from(text, 'utf8') });
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('the files of a page', () => {
  it('have plain paths inside the page', () => {
    expect(cleanPath('index.html')).toBe('index.html');
    expect(cleanPath('./css//app.css')).toBe('css/app.css');
    expect(cleanPath('/js\\chart.js')).toBe('js/chart.js');
    for (const bad of ['', '/', '../secret.txt', 'a/../../b.js', 'a?b.js', 'a#b.js', '100%.css', 'a:b.js', 'x\u0000.js', 'a'.repeat(PAGE_LIMITS.path + 1)]) {
      expect(cleanPath(bad), bad).toBeNull();
    }
  });

  it('are what a folder holds, without its own name, leaving out what is not part of a page', () => {
    const read = readPage({
      files: [
        file('report/index.html', '<html><head><title>Q4</title></head></html>'),
        file('report/js/app.js', 'console.log(1)'),
        file('report/.DS_Store', 'x'),
        file('report/__MACOSX/._app.js', 'x'),
        file('report/notes.docx', 'x'),
        file('report/../etc/passwd', 'x'),
      ],
    });
    expect(read.entry).toBe('index.html');
    expect(read.files.map((f) => f.path)).toEqual(['index.html', 'js/app.js']);
    expect(read.skipped).toEqual([
      { path: 'report/.DS_Store', reason: 'hidden' },
      { path: 'report/__MACOSX/._app.js', reason: 'hidden' },
      { path: 'report/notes.docx', reason: 'type' },
      { path: 'report/../etc/passwd', reason: 'path' },
    ]);
  });

  it('open with index.html, or the only HTML file at the top; a zip is read the same way', () => {
    expect(readPage({ files: [file('Funnel report.html', '<p>Hi</p>')] }).entry).toBe('Funnel report.html');
    expect(() => readPage({ files: [file('a.html', ''), file('b.html', '')] })).toThrow(/several \(a\.html, b\.html\)/);
    expect(() => readPage({ files: [file('app.js', '')] })).toThrow(/needs an HTML file/);
    const zipped = readPage({ zip: zip({ 'site/index.html': '<h1>Zip</h1>', 'site/style.css': 'h1{}' }) });
    expect(zipped.files.map((f) => [f.path, f.content.toString()])).toEqual([
      ['index.html', '<h1>Zip</h1>'],
      ['style.css', 'h1{}'],
    ]);
    expect(() => readPage({ zip: Buffer.from('not a zip') })).toThrow(/damaged/);
  });

  it('have limits: a file of 5 MB, 200 files', () => {
    const big = readPage({ files: [file('index.html', ''), { path: 'big.png', content: Buffer.alloc(PAGE_LIMITS.file + 1) }] });
    expect(big.skipped).toEqual([{ path: 'big.png', reason: 'too_large' }]);
    const many = Array.from({ length: PAGE_LIMITS.files + 1 }, (_, i) => file(`f${i}.js`, ''));
    expect(() => readPage({ files: [file('index.html', ''), ...many] })).toThrow(/at most 200 files/);
  });
});

describe('what a page says about itself', () => {
  it('comes from platform.json, or from a script in its HTML, and its title from <title>', () => {
    const manifest = { title: 'Funnel', data: { leads: { dataset: 'leads' } }, sites: ['https://cdn.jsdelivr.net'] };
    expect(manifestOf({ entry: 'index.html', files: [file('index.html', ''), file('platform.json', JSON.stringify(manifest))] })).toEqual(manifest);
    const inline = `<html><head><script type="application/json" id="platform">${JSON.stringify({ filters: [] })}</script></head></html>`;
    expect(manifestOf({ entry: 'index.html', files: [file('index.html', inline)] })).toEqual({ filters: [] });
    expect(manifestOf({ entry: 'index.html', files: [file('index.html', '<p>No manifest</p>')] })).toEqual({});
    expect(() => manifestOf({ entry: 'index.html', files: [file('index.html', ''), file('platform.json', '{nope')] })).toThrow(/not valid JSON/);
    expect(() => manifestOf({ entry: 'index.html', files: [file('index.html', ''), file('platform.json', '{"title": 3}')] })).toThrow(/title/);
    expect(htmlTitle('<title> Leads &amp; sales </title>')).toBe('Leads & sales');
    expect(htmlTitle('<h1>None</h1>')).toBeNull();
  });

  it('names sites as origins', () => {
    expect(pageSites(['https://cdn.jsdelivr.net/', 'https://n8n.example.com', 'https://cdn.jsdelivr.net'])).toEqual(['https://cdn.jsdelivr.net', 'https://n8n.example.com']);
    expect(() => pageSites(['https://cdn.example.com/lib.js', "https://a.com; script-src *"])).toThrow(/These are not sites/);
  });
});

describe('a page’s address and policy', () => {
  const box = new SecretBox(randomBytes(32));

  it('is signed and expires', () => {
    const token = pageToken(box, { bundle: 'b1', link: 'sl_abc' }, 60, 1_000_000);
    expect(readPageToken(box, token, 1_000_000)).toEqual({ bundle: 'b1', link: 'sl_abc', exp: 1060 });
    expect(readPageToken(box, token, 1_061_000)).toBeNull();
    const [body, mac] = token.split('.');
    const other = Buffer.from(JSON.stringify({ b: 'b2', e: 1060 })).toString('base64url');
    expect(readPageToken(box, `${other}.${mac}`, 1_000_000)).toBeNull();
    expect(readPageToken(new SecretBox(randomBytes(32)), token, 1_000_000)).toBeNull();
    // A signature for another purpose does not pass.
    expect(readPageToken(box, `${body}.${box.mac('another', body!)}`, 1_000_000)).toBeNull();
  });

  it('sandboxes the page: closed, its own files only; allowed, its sites and links too', () => {
    const closed = pageCsp({ folder: 'http://h/page/t/', open: false, sites: ['https://cdn.jsdelivr.net'], ancestors: [] });
    expect(closed).toContain("script-src http://h/page/t/ 'unsafe-inline' 'unsafe-eval'");
    expect(closed).toContain('connect-src http://h/page/t/');
    expect(closed).not.toContain('cdn.jsdelivr.net');
    expect(closed).toContain('sandbox allow-scripts allow-downloads;'.slice(0, -1));
    expect(closed).not.toContain('allow-popups');
    expect(closed).not.toContain('allow-same-origin');
    expect(closed).toContain("form-action 'none'");
    expect(closed).toContain("frame-ancestors 'self'");
    const open = pageCsp({ folder: 'http://h/page/t/', open: true, sites: ['https://cdn.jsdelivr.net'], ancestors: ['https://intranet.example.com'] });
    expect(open).toContain('connect-src http://h/page/t/ https://cdn.jsdelivr.net');
    expect(open).toContain('allow-popups allow-popups-to-escape-sandbox');
    expect(open).toContain("frame-ancestors 'self' https://intranet.example.com");
  });

  it('loads the platform’s script before the page’s own', () => {
    const tag = '<script src="/p/x.js"></script>';
    expect(withBridge('<!doctype html><html><head><title>T</title></head></html>', '/p/x.js')).toBe(`<!doctype html><html><head>${tag}<title>T</title></head></html>`);
    expect(withBridge('<html lang="es"><body>Hi</body></html>', '/p/x.js')).toBe(`<html lang="es"><head>${tag}</head><body>Hi</body></html>`);
    expect(withBridge('<!DOCTYPE html><p>Hi</p>', '/p/x.js')).toBe(`<!DOCTYPE html>${tag}<p>Hi</p>`);
    expect(withBridge('<p>Hi</p>', '/p/x.js')).toBe(`${tag}<p>Hi</p>`);
  });
});

// ---- over HTTP -------------------------------------------------------------------

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;
let ana = '';
let luis = '';

const req = async (method: string, path: string, body?: unknown, cookie = '') => {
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
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers, cookie: set ? set.split(';')[0]! : cookie };
};

const signIn = async (email: string) => (await req('POST', '/api/auth/login', { email, password: PASSWORD })).cookie;

const REPORT = `<!doctype html>
<html><head><title>Campaign report</title>
<script type="application/json" id="platform">${JSON.stringify({
  filters: [{ name: 'period', type: 'date_range', label: 'Period', default: 'last_30_days' }],
  data: { sales: { dataset: 'sales_by_campaign', params: { from: '{{filters.period.from}}' } } },
  sites: ['https://cdn.jsdelivr.net'],
})}</script>
<link rel="stylesheet" href="css/report.css"></head>
<body><div id="out"></div><script src="js/report.js"></script></body></html>`;

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  const who = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, who).saveDataset(DATASET);
  ana = await signIn('ana@demo.com');
  luis = await signIn('luis@demo.com');
  await req('POST', '/api/me/team', { team: 'demo/spain' }, ana);
  await req('POST', '/api/me/team', { team: 'demo/spain' }, luis);
});

afterAll(async () => {
  await world?.db.close();
});

describe('uploading a page', () => {
  it('makes a draft dashboard named after it, with the data and filters its manifest declares', async () => {
    const up = await req(
      'POST',
      '/api/pages',
      {
        files: [
          { path: 'campaigns/index.html', data: b64(REPORT) },
          { path: 'campaigns/css/report.css', data: b64('body { color: navy }') },
          { path: 'campaigns/js/report.js', data: b64('platform.onData(function (s) { document.getElementById("out").textContent = s.data.sales.rows.length; });') },
          { path: 'campaigns/Thumbs.db', data: b64('x') },
        ],
      },
      ana,
    );
    expect(up.status).toBe(201);
    expect(up.json).toMatchObject({
      name: 'campaign-report',
      title: 'Campaign report',
      status: 'created',
      version: 1,
      page: { entry: 'index.html', files: 3, sites: ['https://cdn.jsdelivr.net'], allowed: false },
      skipped: [{ path: 'campaigns/Thumbs.db', reason: 'type' }],
    });
    const d = await req('GET', '/api/dashboards/campaign-report?version=draft', undefined, ana);
    expect(d.json.doc).toMatchObject({ title: 'Campaign report', html: '', page: { bundle: expect.any(String) }, data: { sales: { dataset: 'sales_by_campaign' } } });
    expect(d.json.page).toMatchObject({
      src: expect.stringMatching(/^\/page\/[\w-]+\.[\w-]{43}\/index\.html$/),
      sandbox: 'allow-scripts allow-downloads',
      allowed: false,
      entry: 'index.html',
      sites: ['https://cdn.jsdelivr.net'],
      files: [
        { path: 'css/report.css', size: 20 },
        { path: 'index.html', size: expect.any(Number) },
        { path: 'js/report.js', size: expect.any(Number) },
      ],
      can_allow: true,
    });
    // Its data loads like any dashboard's.
    const data = await req('GET', '/api/dashboards/campaign-report/data?version=draft', undefined, ana);
    expect(data.status).toBe(200);
    expect(data.json.data.sales.rows).toHaveLength(7);
  });

  it('serves its files sandboxed, the HTML with the platform’s script first', async () => {
    const d = await req('GET', '/api/dashboards/campaign-report?version=draft', undefined, ana);
    const src: string = d.json.page.src;
    const folder = src.slice(0, src.lastIndexOf('/') + 1);
    // No session needed: the address grants it.
    const html = await req('GET', src);
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(html.text).toContain(`<head><script src="${folder}__platform.js"></script><title>`);
    const csp = html.headers.get('content-security-policy')!;
    expect(csp).toContain(`script-src ${ORIGIN}${folder} 'unsafe-inline' 'unsafe-eval'`);
    expect(csp).toContain('sandbox allow-scripts allow-downloads');
    expect(csp).not.toContain('cdn.jsdelivr.net');
    expect(html.headers.get('x-content-type-options')).toBe('nosniff');
    expect(html.headers.get('access-control-allow-origin')).toBe('*');

    const css = await req('GET', `${folder}css/report.css`);
    expect(css).toMatchObject({ status: 200, text: 'body { color: navy }' });
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(css.headers.get('content-security-policy')).toContain('sandbox');
    const bridge = await req('GET', `${folder}__platform.js`);
    expect(bridge.status).toBe(200);
    expect(bridge.text).toContain('window.platform');

    expect((await req('GET', `${folder}missing.js`)).status).toBe(404);
    expect((await req('GET', `${folder}..%2F..%2Fapi%2Fme`)).status).toBe(404);
    const [body] = folder.split('/')[2]!.split('.');
    expect((await req('GET', `/page/${body}.${'A'.repeat(43)}/index.html`)).status).toBe(404);
  });

  it('runs closed until a team lead allows it, and only then is published; a viewer cannot allow it', async () => {
    const d = await req('GET', '/api/dashboards/campaign-report?version=draft', undefined, ana);
    const bundle: string = d.json.page.bundle;
    // Nobody but its editors sees a page whose code no lead looked at.
    for (const visibility of ['team', 'private']) {
      expect(await req('POST', '/api/dashboards/campaign-report/publish', { visibility, version: 1 }, ana)).toMatchObject({ status: 400, json: { code: 'page.publish_unallowed' } });
    }
    expect((await req('GET', '/api/dashboards/campaign-report', undefined, luis)).status).toBe(404);
    expect(await req('POST', '/api/dashboards/campaign-report/page/allow', { bundle }, luis)).toMatchObject({ status: 404 });
    expect(await req('POST', '/api/dashboards/campaign-report/page/allow', { bundle: '00000000-0000-4000-8000-000000000000' }, ana)).toMatchObject({ status: 404 });

    expect(await req('POST', '/api/dashboards/campaign-report/page/allow', { bundle }, ana)).toMatchObject({ status: 200, json: { allowed: true, sites: ['https://cdn.jsdelivr.net'] } });
    const after = await req('GET', '/api/dashboards/campaign-report?version=draft', undefined, ana);
    expect(after.json.page).toMatchObject({ allowed: true, sandbox: 'allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox', allowed_by: 'Ana', can_allow: false });
    const csp = (await req('GET', after.json.page.src)).headers.get('content-security-policy')!;
    expect(csp).toContain('https://cdn.jsdelivr.net');
    expect(csp).toContain('allow-popups');
    const logged = await world.db.query<{ target: string; details: Record<string, unknown> }>("SELECT target, details FROM audit_log WHERE action = 'page.allow'");
    expect(logged).toEqual([{ target: 'campaign-report', details: { sites: ['https://cdn.jsdelivr.net'], files: 3 } }]);

    expect(await req('POST', '/api/dashboards/campaign-report/publish', { visibility: 'team', version: 1 }, ana)).toMatchObject({ status: 200 });
    const seen = await req('GET', '/api/dashboards/campaign-report', undefined, luis);
    // A viewer sees the page, not what it is made of, and cannot allow it.
    expect(seen.json.page).toEqual({ src: expect.any(String), sandbox: 'allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox', allowed: true });
    expect(await req('POST', '/api/dashboards/campaign-report/page/allow', { bundle }, luis)).toMatchObject({ status: 403, json: { code: 'page.lead_only' } });
  });

  it('uploaded again over the same dashboard is a new draft, closed again; the same files stay allowed', async () => {
    const again = await req('POST', '/api/pages', { name: 'campaign-report', files: [{ path: 'index.html', data: b64(REPORT.replace('<div id="out">', '<div id="out" class="v2">')) }] }, ana);
    expect(again.json).toMatchObject({ status: 'updated', version: 2, page: { allowed: false } });
    // It keeps the dashboard's title and data, and the manifest's.
    const d = await req('GET', '/api/dashboards/campaign-report?version=draft', undefined, ana);
    expect(d.json.doc).toMatchObject({ title: 'Campaign report', data: { sales: { dataset: 'sales_by_campaign' } } });
    expect(d.json.page.allowed).toBe(false);
    // The very files a lead allowed, uploaded again, are allowed still.
    const same = await req(
      'POST',
      '/api/pages',
      {
        name: 'campaign-report',
        files: [
          { path: 'index.html', data: b64(REPORT) },
          { path: 'css/report.css', data: b64('body { color: navy }') },
          { path: 'js/report.js', data: b64('platform.onData(function (s) { document.getElementById("out").textContent = s.data.sales.rows.length; });') },
        ],
      },
      ana,
    );
    expect(same.json).toMatchObject({ status: 'updated', version: 3, page: { allowed: true } });
    expect(await req('POST', '/api/pages', { name: 'campaign-report', files: [{ path: 'index.html', data: b64(REPORT.replace('<div id="out">', '<div id="out" class="v2">')) }] }, ana)).toMatchObject({
      json: { version: 4, page: { allowed: false } },
    });
    // A dashboard of blocks is not replaced by a page.
    await new Dashboards(world.services, (await authenticate(world.db, world.tokens.anaSpain))!).save({
      name: 'blocks',
      doc: { title: 'Blocks', html: '<section data-block="A"><p>Hi</p></section>' },
      source: 'mcp',
    });
    expect(await req('POST', '/api/pages', { name: 'blocks', files: [{ path: 'index.html', data: b64('<p>x</p>') }] }, ana)).toMatchObject({
      status: 400,
      json: { code: 'page.not_a_page' },
    });
    expect(await req('POST', '/api/pages', {}, ana)).toMatchObject({ status: 400, json: { code: 'page.nothing' } });
  });

  it('is checked like any dashboard: a dataset it names must exist, and it has no blocks', async () => {
    const bad = JSON.stringify({ data: { x: { dataset: 'nope' } } });
    const up = await req('POST', '/api/pages', { files: [{ path: 'index.html', data: b64('<p>x</p>') }, { path: 'platform.json', data: b64(bad) }] }, ana);
    expect(up.status).toBe(400);
    expect(up.json.error).toMatch(/Dataset "nope" does not exist/);
    const boards = new Dashboards(world.services, (await authenticate(world.db, world.tokens.anaSpain))!);
    const d = await boards.get('campaign-report', 'draft');
    await expect(boards.save({ name: 'campaign-report', doc: { ...d.doc, html: '<section data-block="A"></section>' }, source: 'mcp' })).rejects.toThrow(/leave html empty/);
    await expect(boards.save({ name: 'other', doc: { title: 'X', html: '', page: { bundle: '00000000-0000-4000-8000-000000000000' } }, source: 'mcp' })).rejects.toThrow(/not a page of this team/);
    // Another team's page files are not this team's.
    const eva = new Dashboards(world.services, (await authenticate(world.db, world.tokens.evaColombia))!);
    await expect(eva.save({ name: 'stolen', doc: { title: 'X', html: '', page: d.doc.page }, source: 'mcp' })).rejects.toThrow(/not a page of this team/);
  });

  it('opens from a share link, without a session', async () => {
    // Version 4 has new files no lead allowed: version 3, the allowed ones, is what can be published.
    expect(await req('POST', '/api/dashboards/campaign-report/publish', { visibility: 'team', version: 4 }, ana)).toMatchObject({ status: 400 });
    await req('POST', '/api/dashboards/campaign-report/revert', { version: 3, base_version: 4 }, ana);
    expect(await req('POST', '/api/dashboards/campaign-report/publish', { visibility: 'team', version: 5 }, ana)).toMatchObject({ status: 200 });
    const link = await req('POST', '/api/dashboards/campaign-report/links', { expires_days: 7 }, ana);
    const token = (link.json.url as string).split('/').pop()!;
    const shared = await req('GET', `/api/shared/${token}`);
    expect(shared.json.page).toEqual({ src: expect.stringMatching(/^\/page\//), sandbox: expect.stringContaining('allow-popups'), allowed: true });
    expect((await req('GET', shared.json.page.src)).status).toBe(200);
  });

  it('is forgotten once no version draws it', async () => {
    const before = await world.db.query<{ n: string }>('SELECT count(*) AS n FROM page_bundles');
    await world.db.query("INSERT INTO page_bundles (id, team_id, sha256, entry, size, created_at) SELECT gen_random_uuid(), team_id, 'orphan', 'index.html', 1, now() - interval '2 days' FROM page_bundles LIMIT 1");
    const swept = await sweep(world.db);
    expect(swept['page_bundles']).toBe(1);
    expect((await world.db.query<{ n: string }>('SELECT count(*) AS n FROM page_bundles'))[0]!.n).toBe(before[0]!.n);
  });
});

describe('pages waiting for a lead', () => {
  it('are listed in the team’s settings, even in a draft only its owner sees, and allowed there', async () => {
    // Luis (a viewer) uploads a page: a draft only he sees, closed.
    const up = await req('POST', '/api/pages', { files: [{ path: 'index.html', data: b64('<title>Luis page</title><p>Hi</p>') }] }, luis);
    expect(up.json).toMatchObject({ name: 'luis-page', page: { allowed: false } });
    expect((await req('GET', '/api/dashboards/luis-page?version=draft', undefined, ana)).status).toBe(404);
    const team = await req('GET', '/api/admin/teams/demo/spain', undefined, ana);
    expect(team.json.pages_waiting).toBe(1);
    const list = await req('GET', '/api/admin/teams/demo/spain/pages', undefined, ana);
    expect(list.json.pages).toEqual([
      {
        bundle: up.json.page.bundle,
        dashboard: 'luis-page',
        title: 'Luis page',
        owner: 'Luis',
        uploaded_at: expect.any(String),
        entry: 'index.html',
        sites: [],
        size: expect.any(Number),
        files: [{ path: 'index.html', size: expect.any(Number) }],
        folder: expect.stringMatching(/^\/page\/[\w-]+\.[\w-]{43}\/$/),
      },
    ]);
    expect((await req('GET', `${list.json.pages[0].folder}index.html`)).text).toContain('<p>Hi</p>');
    // Only who manages the team sees them.
    expect((await req('GET', '/api/admin/teams/demo/spain/pages', undefined, luis)).status).toBe(404);
    expect((await req('POST', `/api/admin/teams/demo/spain/pages/${up.json.page.bundle}/allow`, {}, luis)).status).toBe(404);

    expect(await req('POST', `/api/admin/teams/demo/spain/pages/${up.json.page.bundle}/allow`, {}, ana)).toMatchObject({ status: 200, json: { allowed: true } });
    expect((await req('GET', '/api/admin/teams/demo/spain/pages', undefined, ana)).json.pages).toEqual([]);
    const logged = await world.db.query<{ target: string; details: unknown }>("SELECT target, details FROM audit_log WHERE action = 'page.allow' ORDER BY id DESC LIMIT 1");
    expect(logged[0]).toEqual({ target: 'luis-page', details: { sites: [], files: 1 } });
    // Now it can be published, by its owner, for himself.
    expect((await req('POST', '/api/dashboards/luis-page/publish', { visibility: 'private', version: 1 }, luis)).status).toBe(200);
  });
});

describe('over MCP', () => {
  async function client(token: string) {
    const who = (await authenticate(world.db, token))!;
    const server = buildMcpServer(world.services, who);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const c = new Client({ name: 'test', version: '1.0.0' });
    await c.connect(clientSide);
    return c;
  }
  const call = async (c: Client, name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text) };
  };

  it('an assistant publishes a page it wrote, and reads its files to change them', async () => {
    const c = await client(world.tokens.anaSpain);
    const saved = await call(c, 'save_page', {
      name: 'weekly',
      title: 'Weekly',
      files: [
        { path: 'index.html', text: '<html><head></head><body><canvas id="c"></canvas><script src="app.js"></script></body></html>' },
        { path: 'app.js', text: 'platform.onData(function (s) { draw(s.data.sales.rows); });' },
        { path: 'logo.png', base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
      ],
      data: { sales: { dataset: 'sales_by_campaign' } },
    });
    expect(saved.data).toMatchObject({ name: 'weekly', status: 'created', page: { files: 3, allowed: false }, url: 'http://127.0.0.1:4000/d/weekly?version=draft' });
    expect(saved.data.next).toMatch(/Until a team lead allows it/);
    const files = await call(c, 'get_page_files', { name: 'weekly' });
    expect(files.data).toMatchObject({
      entry: 'index.html',
      allowed: false,
      files: [
        { path: 'app.js', text: expect.stringContaining('platform.onData') },
        { path: 'index.html', text: expect.stringContaining('<canvas') },
        { path: 'logo.png', size: 4 },
      ],
    });
    expect((await call(c, 'get_page_files', { name: 'blocks' })).text).toMatch(/drawn with blocks/);
    // A page keeps its "page" when its settings change through save_dashboard.
    const d = (await call(c, 'get_dashboard', { name: 'weekly' })).data;
    const resaved = await call(c, 'save_dashboard', { name: 'weekly', doc: { ...d.doc, title: 'Weekly sales' }, base_version: d.version.number });
    expect(resaved.data).toMatchObject({ status: 'updated' });
  });

  it('the web app’s assistant writes blocks: it has no page tools', async () => {
    const who = (await authenticate(world.db, world.tokens.anaSpain))!;
    const server = buildMcpServer(world.services, who, { source: 'ai' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const c = new Client({ name: 'test', version: '1.0.0' });
    await c.connect(clientSide);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain('save_dashboard');
    expect(names).not.toContain('save_page');
    expect(names).not.toContain('get_page_files');
  });
});
