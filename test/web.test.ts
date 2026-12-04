import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WEB_DIR } from '../src/http/static.js';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { Dashboards } from '../src/dashboards/service.js';
import { authenticate } from '../src/auth.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';
import { Workspace } from '../src/workspace.js';

/** The web API, sessions, permissions, publishing, the frame and plugin files. */

const ORIGIN = 'http://localhost';
let world: World;
let app: Hono;

class Browser {
  cookie = '';
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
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
    return { status: res.status, json, text, headers: res.headers };
  }
  async login(email: string, password = PASSWORD) {
    return this.req('POST', '/api/auth/login', { email, password });
  }
}

async function seedDashboard() {
  const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
  await new Workspace(world.services, ana).saveDataset(DATASET);
  await new Dashboards(world.services, ana).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
}

beforeAll(async () => {
  world = await buildWorld();
  app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
  await seedDashboard();
});

afterAll(async () => {
  await world?.db.close();
});

describe('sign-in', () => {
  it('rejects wrong passwords and accepts the right one', async () => {
    const b = new Browser();
    expect((await b.login('ana@demo.com', 'wrong password')).status).toBe(401);
    expect((await b.req('GET', '/api/me')).status).toBe(401);
    const ok = await b.login('ANA@demo.com');
    expect(ok.status).toBe(200);
    expect(b.cookie).toMatch(/^pt_session=/);
    const me = await b.req('GET', '/api/me');
    expect(me.json.user.name).toBe('Ana');
    expect(me.json.teams.map((t: { id: string; role: string }) => `${t.id}:${t.role}`)).toEqual(['demo/colombia:viewer', 'demo/spain:lead']);
  });

  it('refuses state changes from other sites', async () => {
    const b = new Browser();
    await b.login('ana@demo.com');
    const res = await b.req('POST', '/api/me/team', { team: 'demo/spain' }, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });

  it('signs out', async () => {
    const b = new Browser();
    await b.login('eva@demo.com');
    await b.req('POST', '/api/auth/logout', {});
    expect((await b.req('GET', '/api/me')).status).toBe(401);
  });
});

describe('dashboards in the web app', () => {
  it('keeps a draft private until it is published', async () => {
    const luis = new Browser();
    await luis.login('luis@demo.com');
    expect((await luis.req('GET', '/api/dashboards?scope=team')).json.dashboards).toEqual([]);
    expect((await luis.req('GET', '/api/dashboards/sales')).status).toBe(404);

    const ana = new Browser();
    await ana.login('ana@demo.com');
    await ana.req('POST', '/api/me/team', { team: 'demo/spain' });
    const mine = await ana.req('GET', '/api/dashboards?scope=mine');
    expect(mine.json.dashboards).toEqual([expect.objectContaining({ name: 'sales', published: false, visibility: 'private' })]);
    const draft = await ana.req('GET', '/api/dashboards/sales?version=draft');
    expect(draft.json).toMatchObject({ version: { kind: 'draft', number: 1 }, can_publish_team: true, frame_plugins: ['core'] });
  });

  it('loads data with the viewer permissions and resolves the date filter', async () => {
    const ana = new Browser();
    await ana.login('ana@demo.com');
    await ana.req('POST', '/api/me/team', { team: 'demo/spain' });
    world.calls.length = 0;
    const res = await ana.req('GET', '/api/dashboards/sales/data?version=draft&period=custom&period.from=2026-11-01&period.to=2026-11-15');
    expect(res.status).toBe(200);
    expect(res.json.filters.period).toEqual({
      preset: 'custom',
      from: '2026-11-01',
      to: '2026-11-15',
      previous_from: '2026-10-11',
      previous_to: '2026-10-25',
    });
    expect(res.json.data.sales.columns.map((c: { name: string }) => c.name)).toEqual(['campaign', 'sales']);
    expect(world.calls[0]).toMatchObject({ password: 'secret-spain', options: { params: { from: '2026-11-01' }, maxRows: 5000 } });
  });

  it('only lets editors and leads publish for the team', async () => {
    const ana = new Browser();
    await ana.login('ana@demo.com');
    await ana.req('POST', '/api/me/team', { team: 'demo/spain' });
    expect((await ana.req('POST', '/api/dashboards/sales/publish', { visibility: 'everyone', version: 1 })).status).toBe(400);
    expect((await ana.req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 1 })).status).toBe(200);

    const luis = new Browser();
    await luis.login('luis@demo.com');
    const team = await luis.req('GET', '/api/dashboards?scope=team');
    expect(team.json.dashboards).toEqual([expect.objectContaining({ name: 'sales', published: true, can_edit: false })]);
    const view = await luis.req('GET', '/api/dashboards/sales');
    expect(view.json).toMatchObject({ version: { kind: 'published' }, can_publish_team: false, can_publish_private: false });
    expect((await luis.req('GET', '/api/dashboards/sales?version=draft')).status).toBe(404);
    expect((await luis.req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: 1 })).status).toBe(403);
  });

  it('separates teams and follows the active team', async () => {
    const ana = new Browser();
    await ana.login('ana@demo.com');
    await ana.req('POST', '/api/me/team', { team: 'demo/colombia' });
    expect((await ana.req('GET', '/api/dashboards')).json.dashboards).toEqual([]);
    expect((await ana.req('GET', '/api/dashboards/sales')).status).toBe(404);
    expect((await ana.req('POST', '/api/me/team', { team: 'other/team' })).status).toBe(400);
    await ana.req('POST', '/api/me/team', { team: 'demo/spain' });
    expect((await ana.req('GET', '/api/dashboards')).json.dashboards).toHaveLength(1);
    const again = new Browser();
    await again.login('ana@demo.com');
    expect((await again.req('GET', '/api/me')).json.active_team).toBe('demo/spain');
  });

  it('creates and revokes personal tokens for the active team', async () => {
    const eva = new Browser();
    await eva.login('eva@demo.com');
    const created = await eva.req('POST', '/api/tokens', { name: 'Claude Code' });
    expect(created.json.token).toMatch(/^pt_/);
    expect(created.json.mcp_url).toBe('http://127.0.0.1:4000/mcp');
    expect((await authenticate(world.db, created.json.token))?.teamSlug).toBe('colombia');
    const list = await eva.req('GET', '/api/tokens');
    expect(list.json.tokens.map((t: { name: string }) => t.name)).toContain('Claude Code');
    expect((await eva.req('DELETE', `/api/tokens/${created.json.prefix}`)).status).toBe(200);
    expect(await authenticate(world.db, created.json.token)).toBeNull();
  });
});

describe('frame and plugin files', () => {
  it('serves the frame sandboxed, with a strict policy and only known plugins', async () => {
    const res = await new Browser().req('GET', '/frame?plugins=core,funnel,../../etc');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain('sandbox allow-scripts');
    // Scripts are allowed by the hash of their text, and by address for the fallback:
    // code in the frame cannot add a script from anywhere else.
    const sources = /script-src ([^;]*)/.exec(csp)?.[1]?.split(' ') ?? [];
    const addresses = sources.filter((s) => s.startsWith('http'));
    expect(addresses.map((s) => new URL(s).pathname)).toEqual([
      '/static/vendor/echarts.min.js',
      '/static/frame/frame.js',
      '/plugins/core/index.js',
      '/plugins/funnel/index.js',
    ]);
    expect(sources.every((s) => s.startsWith('http') || /^'sha256-[A-Za-z0-9+/=]+'$/.test(s))).toBe(true);
    expect(csp).not.toContain('nonce-');
    expect(/script-src[^;]*'unsafe-inline'/.test(csp)).toBe(false);
    // The bootstrap, the only inline script, is the one the policy names.
    const inline = [...res.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(inline).toHaveLength(1);
    expect(sources).toContain(`'sha256-${createHash('sha256').update(inline[0]!).digest('base64')}'`);
    // The list the bootstrap reads names each script with its version; the versioned
    // address is kept for good, and its text has the hash the policy allows.
    const boot = JSON.parse(/<script type="application\/json" id="pt-boot">([^<]*)<\/script>/.exec(res.text)![1]!) as {
      scripts: { src: string; v: string }[];
      fonts: { src: string; eager: boolean; family: string; unicodeRange: string }[];
    };
    const echarts = boot.scripts.find((x) => x.src === '/static/vendor/echarts.min.js')!;
    const served = await new Browser().req('GET', `${echarts.src}?v=${echarts.v}`);
    expect(served.headers.get('cache-control')).toContain('immutable');
    expect(sources).toContain(`'sha256-${createHash('sha256').update(served.text).digest('base64')}'`);
    // The stylesheet and its fonts come from the parent as well: no link the frame would load itself.
    expect(res.text).not.toContain('rel="stylesheet"');
    if (existsSync(join(WEB_DIR, 'frame', 'frame.css'))) {
      // Built: each font file is listed, and the Latin subsets are the ones handed over as bytes.
      expect(boot.fonts.length).toBeGreaterThan(0);
      expect(boot.fonts.every((f) => /^\/(assets|static\/frame)\/[\w-]+\.woff2$/.test(f.src))).toBe(true);
      const eager = boot.fonts.filter((f) => f.eager);
      expect(eager.length).toBeGreaterThan(0);
      expect(eager.every((f) => /(^|,)U\+\?\?(,|$)/.test(f.unicodeRange) && /latin-(wght|\d+)-normal/.test(f.src))).toBe(true);
      expect(boot.fonts.filter((f) => !f.eager).every((f) => !/-latin-(wght|\d+)-normal/.test(f.src))).toBe(true);
    }
    expect(res.text).toContain('/plugins/core/index.js');
    expect(res.text).toContain('/plugins/funnel/index.js');
    expect(res.text).not.toContain('etc');
  });

  it('serves plugin files and nothing outside them', async () => {
    const ok = await new Browser().req('GET', '/plugins/funnel/index.js');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('*');
    expect((await new Browser().req('GET', '/plugins/funnel/..%2F..%2Fpackage.json')).status).toBe(404);
    expect((await new Browser().req('GET', '/plugins/nope/index.js')).status).toBe(404);
  });
});
