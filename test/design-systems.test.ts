import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { addOrganizationAdmin } from '../src/access.js';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { parseTokens } from '../src/design-systems.js';
import {
  accentProblem,
  cleanDesign,
  contrast,
  DEFAULT_PALETTE,
  designVariables,
  PLATFORM_DESIGN,
  SURFACES,
  themeColors,
  type DesignTokens,
} from '../src/shared/design.js';
import { ACCENTS } from '../src/shared/template.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/** Design systems: an organization's colors, type and styles, a team's default, and a dashboard's own pick. */

const BRAND: DesignTokens = {
  accent: '#1d4ed8',
  palette: ['#1d4ed8', '#ea580c', '#0d9488', '#a21caf'],
  font: 'system',
  display: 'body',
  radius: 12,
  cards: 'shadow',
  tables: 'stripes',
};

describe('the tokens', () => {
  it('take an accent only when it reads as text on the page, in both themes', () => {
    for (const [, a] of Object.entries(ACCENTS)) expect(accentProblem(a.light[0])).toBeNull();
    expect(accentProblem('#f2a600')).toMatchObject({ contrast: expect.any(Number) });
    const dark = themeColors(BRAND, 'dark');
    // A darker accent than the dark page can show is lightened until it reads there, on its own soft ground too.
    expect(contrast(dark.accent, SURFACES.dark.sunken)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.accent, dark.accentSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(themeColors(BRAND, 'light').accent, themeColors(BRAND, 'light').accentSoft)).toBeGreaterThanOrEqual(4.5);
    // The platform's accents keep their tuned pairs.
    expect(themeColors({ ...BRAND, accent: ACCENTS.violet.light[0] }, 'dark')).toMatchObject({ accent: ACCENTS.violet.dark[0], accentSoft: ACCENTS.violet.dark[1] });
  });

  it("draw series in the system's colors, lightened where the dark page hides them, and the platform's with their dark versions", () => {
    expect(themeColors(PLATFORM_DESIGN, 'dark').series).toEqual(DEFAULT_PALETTE.dark);
    const dark = themeColors({ ...BRAND, palette: ['#1e1b4b', '#0d9488', '#a21caf'] }, 'dark').series;
    expect(contrast(dark[0]!, SURFACES.dark.surface)).toBeGreaterThanOrEqual(3);
    expect(dark[1]).toBe('#0d9488');
    // Eight series variables, repeating a shorter palette; the accent only when the page has none of its own.
    const vars = designVariables(BRAND, 'light', false);
    expect([vars['--s1'], vars['--s5'], vars['--s8']]).toEqual(['#1d4ed8', '#1d4ed8', '#a21caf']);
    expect(vars['--accent']).toBeUndefined();
    expect(vars['--radius']).toBe('12px');
    expect(vars['--display']).toBe(vars['--font']);
    expect(designVariables(BRAND, 'light', true)['--accent']).toBe('#1d4ed8');
  });

  it('are checked with a reason when a person writes them, and read leniently when stored', () => {
    expect(parseTokens({ ...BRAND, accent: '#1D4ED8', palette: ['#abc', '#ea580c', '#0d9488'] })).toMatchObject({ accent: '#1d4ed8', palette: ['#aabbcc', '#ea580c', '#0d9488'] });
    expect(() => parseTokens({ ...BRAND, accent: '#ffd166' })).toThrow(/too light to read as text/);
    expect(() => parseTokens({ ...BRAND, accent: 'blue' })).toThrow(/must be a color/);
    expect(() => parseTokens({ ...BRAND, palette: ['#111111', '#222222'] })).toThrow(/3 to 8 colors/);
    expect(() => parseTokens({ ...BRAND, palette: ['#111111', '#111111', '#222222'] })).toThrow(/must be different/);
    expect(() => parseTokens({ ...BRAND, radius: 20 })).toThrow(/"radius" must be one of: 4, 6, 8, 12/);
    expect(() => parseTokens('x')).toThrow(/object of tokens/);
    expect(cleanDesign({ accent: '#ffd166', palette: ['#111111'], font: 'comic', radius: 6 })).toEqual({ ...PLATFORM_DESIGN, radius: 6 });
    expect(cleanDesign(null)).toBeNull();
  });
});

describe('design systems in the app', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let ana = '';
  const req = async (method: string, path: string, body?: unknown, who = ana) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(who ? { cookie: who } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    const json = (await res.json().catch(() => undefined)) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: res.status, json, cookie: set ? set.split(';')[0]! : who };
  };
  const signIn = async (email: string, team = 'demo/spain') => {
    const login = await req('POST', '/api/auth/login', { email, password: PASSWORD }, '');
    await req('POST', '/api/me/team', { team }, login.cookie);
    return login.cookie;
  };
  const draft = async () => (await req('GET', '/api/dashboards/sales?version=draft')).json;
  const look = async (l: Record<string, unknown>) => req('POST', '/api/dashboards/sales/edit', { edit: { op: 'look', look: l }, base_version: (await draft()).version.number });

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    const principal = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, principal).saveDataset(DATASET);
    await new Dashboards(world.services, principal).save({ name: 'sales', doc: sampleDashboard(), source: 'mcp' });
    ana = await signIn('ana@demo.com');
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it("are the organization admins' to create, change and list", async () => {
    // A team lead who is not an organization admin cannot: the organization looks missing.
    expect((await req('POST', '/api/admin/orgs/demo/design-systems', { name: 'Brand', tokens: BRAND })).status).toBe(404);
    await addOrganizationAdmin(world.db, { organization: 'demo', email: 'ana@demo.com' });
    const created = await req('POST', '/api/admin/orgs/demo/design-systems', { name: 'Brand', tokens: BRAND });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ id: 'brand', name: 'Brand', tokens: BRAND, teams: [], updated_by: 'Ana' });
    // Same name: an id of its own.
    expect((await req('POST', '/api/admin/orgs/demo/design-systems', { name: 'Brand', tokens: PLATFORM_DESIGN })).json.id).toBe('brand-2');
    // "platform" names the platform's look: never a system's id.
    expect((await req('POST', '/api/admin/orgs/demo/design-systems', { name: 'Platform', tokens: PLATFORM_DESIGN })).json.id).toBe('platform-2');
    const wrong = await req('POST', '/api/admin/orgs/demo/design-systems', { name: 'Pale', tokens: { ...BRAND, accent: '#ffd166' } });
    expect(wrong).toMatchObject({ status: 400, json: { code: 'design.accent_contrast', params: { p1: '#ffd166' } } });
    expect((await req('POST', '/api/admin/orgs/demo/design-systems', { name: ' ', tokens: BRAND })).json.code).toBe('design.name');

    const renamed = await req('PUT', '/api/admin/orgs/demo/design-systems/brand-2', { name: 'Retail', tokens: { ...PLATFORM_DESIGN, radius: 4 } });
    expect(renamed.json).toMatchObject({ id: 'brand-2', name: 'Retail', tokens: { radius: 4 } });
    expect((await req('PUT', '/api/admin/orgs/demo/design-systems/nope', { name: 'X', tokens: BRAND })).status).toBe(404);
    expect((await req('DELETE', '/api/admin/orgs/demo/design-systems/platform-2')).status).toBe(200);

    const org = await req('GET', '/api/admin/orgs/demo');
    expect(org.json.design_systems.map((d: { id: string; name: string }) => [d.id, d.name])).toEqual([
      ['brand', 'Brand'],
      ['brand-2', 'Retail'],
    ]);
    const log = await req('GET', '/api/admin/orgs/demo/audit');
    expect(log.json.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['design.create', 'design.update', 'design.delete']));
  });

  it("draw a team's dashboards once the team picks one, and the page's look can pick another", async () => {
    expect((await draft()).design).toBeNull();
    expect((await req('PUT', '/api/admin/teams/demo/spain/design-system', { design: 'nope' })).status).toBe(404);
    expect((await req('PUT', '/api/admin/teams/demo/spain/design-system', { design: 'brand' })).json).toEqual({ design: 'brand' });
    expect((await req('GET', '/api/admin/teams/demo/spain')).json.design).toMatchObject({ default: 'brand', systems: [{ id: 'brand' }, { id: 'brand-2' }] });
    expect((await req('GET', '/api/admin/orgs/demo')).json.design_systems[0].teams).toEqual(['Spain']);

    expect((await draft()).design).toEqual({ id: 'brand', name: 'Brand', tokens: BRAND });
    // Members see the choices for their dashboards' look.
    const luis = await signIn('luis@demo.com');
    expect((await req('GET', '/api/design-systems', undefined, luis)).json).toMatchObject({ default: 'brand', systems: [{ id: 'brand', name: 'Brand' }, { id: 'brand-2', name: 'Retail' }] });

    // The page picks another, or the platform's look; a system the organization lacks is not saved.
    expect((await look({ design: 'brand-2' })).status).toBe(200);
    expect((await draft()).design.id).toBe('brand-2');
    expect((await draft()).doc.look).toEqual({ design: 'brand-2' });
    expect((await look({ design: 'platform' })).status).toBe(200);
    expect((await draft()).design).toBeNull();
    const missing = await look({ design: 'gone' });
    expect(missing).toMatchObject({ status: 404, json: { code: 'design.not_found' } });
    // Under a system, emerald is a choice like any other accent; without one it is the default and stays out.
    await look({ accent: 'emerald' });
    expect((await draft()).doc.look).toEqual({ accent: 'emerald' });
    await look({ design: 'platform', accent: 'emerald' });
    expect((await draft()).doc.look).toEqual({ design: 'platform' });
  });

  it('leave the dashboards in the platform\'s look when deleted, and a team can go back to it', async () => {
    await look({ design: 'brand-2' });
    await req('DELETE', '/api/admin/orgs/demo/design-systems/brand-2');
    // The page still names it, and is drawn with the team's.
    expect((await draft()).design.id).toBe('brand');
    expect((await req('PUT', '/api/admin/teams/demo/spain/design-system', { design: null })).json).toEqual({ design: null });
    expect((await draft()).design).toBeNull();
    const log = await req('GET', '/api/admin/orgs/demo/audit');
    expect(log.json.entries.map((e: { action: string }) => e.action)).toContain('team.design_system');
  });

  it("show a shared dashboard in its own team's design system", async () => {
    await req('PUT', '/api/admin/teams/demo/spain/design-system', { design: 'brand' });
    expect((await req('POST', '/api/dashboards/sales/publish', { visibility: 'team', version: (await draft()).version.number })).status).toBe(200);
    const link = await req('POST', '/api/dashboards/sales/links', { expires_days: 30 });
    expect(link.status).toBe(200);
    const token = String(link.json.url ?? '').split('/').pop();
    const shown = await req('GET', `/api/shared/${token}`, undefined, '');
    expect(shown.status).toBe(200);
    expect(shown.json.design).toMatchObject({ id: 'brand', tokens: BRAND });
  });
});
