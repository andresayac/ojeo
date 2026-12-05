import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate, type Principal } from '../src/auth.js';
import { wizardLines } from '../src/ai/create.js';
import { layoutOf } from '../src/dashboards/layout.js';
import { Dashboards } from '../src/dashboards/service.js';
import { TeamShares } from '../src/dashboards/team-shares.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, DATASET, PASSWORD, sampleDashboard, type World } from './helpers.js';

/**
 * The template gallery: published dashboards a team offers as a starting
 * point, with what each is good for and the shape of its page (no data).
 *
 * Team demo/spain: Ana (lead), Luis (viewer). Eva is an editor in demo/colombia.
 */

describe('the shape of a page', () => {
  it('lists its blocks with their width and what each shows, without data', () => {
    const html = `
      <section data-block="Summary"><h2 class="title">Sales {{sales.sales|sum}}</h2><div class="kpis"><pt-kpi data="s" value="v"></pt-kpi></div></section>
      <section data-block="Trend" data-width="two-thirds"><pt-line-chart data="s"></pt-line-chart></section>
      <section data-block="Detail" data-width="third"><table class="table"><tr><td>{{r.x}}</td></tr></table></section>
      <section data-block="Note" data-width="giant"><p>Read me.</p></section>`;
    expect(layoutOf(html)).toEqual([
      { label: 'Sales', width: 'full', kind: 'figures' },
      { label: 'Trend', width: 'two-thirds', kind: 'chart' },
      { label: 'Detail', width: 'third', kind: 'table' },
      { label: 'Note', width: 'full', kind: 'text' },
    ]);
  });

  it('draws only the first tab of a page with tabs', () => {
    const html = '<section data-block="A" data-tab="one"><p>a</p></section><section data-block="B" data-tab="two"><pt-bar-chart data="s"></pt-bar-chart></section>';
    expect(layoutOf(html, [{ id: 'one' }, { id: 'two' }]).map((b) => b.label)).toEqual(['A']);
  });
});

describe('a team template', () => {
  const ORIGIN = 'http://localhost';
  let world: World;
  let app: Hono;
  let ana: Principal;
  let boards: Dashboards;
  const cookies: Record<string, string> = {};
  const req = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'localhost',
        ...(cookies[who] ? { cookie: cookies[who] } : {}),
        ...(method !== 'GET' ? { origin: ORIGIN } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookies[who] = set.split(';')[0]!;
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const signIn = async (who: string, email: string, team: string) => {
    await req(who, 'POST', '/api/auth/login', { email, password: PASSWORD });
    await req(who, 'POST', '/api/me/team', { team });
  };

  beforeAll(async () => {
    world = await buildWorld();
    app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, ana).saveDataset(DATASET);
    boards = new Dashboards(world.services, ana);
    await boards.save({ name: 'sales', doc: { ...sampleDashboard(), description: 'Sales by campaign.' }, source: 'mcp' });
    await boards.save({ name: 'draft-only', doc: sampleDashboard(), source: 'mcp' });
    await signIn('ana', 'ana@demo.com', 'demo/spain');
    await signIn('luis', 'luis@demo.com', 'demo/spain');
    await signIn('eva', 'eva@demo.com', 'demo/colombia');
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('is offered once published for the team, by whoever may share it, with what it is good for', async () => {
    expect((await req('ana', 'PUT', '/api/dashboards/sales/template', { note: 'x' })).json.code).toBe('dashboard.template_unpublished');
    await boards.publish('sales', 'team', 1);
    expect((await req('luis', 'PUT', '/api/dashboards/sales/template', { note: 'x' })).json.code).toBe('dashboard.cannot_template');
    expect((await req('ana', 'PUT', '/api/dashboards/sales/template', { note: 'x'.repeat(301) })).json.code).toBe('dashboard.template_note');
    const offered = await req('ana', 'PUT', '/api/dashboards/sales/template', { note: '  The weekly sales review:\n figures and campaigns. ' });
    expect(offered.json).toEqual({ name: 'sales', title: 'Sales', note: 'The weekly sales review: figures and campaigns.' });
    expect((await req('luis', 'GET', '/api/dashboards/sales')).json.template).toMatchObject({ note: 'The weekly sales review: figures and campaigns.', by: 'Ana' });
  });

  it('is in the gallery of those who see it, with the shape of its page', async () => {
    const gallery = (await req('luis', 'GET', '/api/templates')).json;
    expect(gallery.team).toEqual([
      {
        name: 'sales',
        title: 'Sales',
        description: 'Sales by campaign.',
        note: 'The weekly sales review: figures and campaigns.',
        by: 'Ana',
        at: expect.any(String),
        area: null,
        layout: [
          { label: 'Sales', width: 'full', kind: 'figures' },
          { label: 'By campaign', width: 'half', kind: 'chart' },
          { label: 'Detail', width: 'half', kind: 'table' },
        ],
      },
    ]);
    expect(gallery.shared).toEqual([]);
    // Another team does not see it, unless it is shared with it as a template.
    expect((await req('eva', 'GET', '/api/templates')).json).toEqual({ team: [], shared: [] });
    await new TeamShares(world.services, ana).share('sales', { team: 'demo/colombia', mode: 'template' });
    expect((await req('eva', 'GET', '/api/templates')).json.shared).toMatchObject([{ title: 'Sales', team: 'Spain', layout: [{ kind: 'figures' }, { kind: 'chart' }, { kind: 'table' }] }]);
  });

  it('leaves the gallery while private, and when no longer offered; both are logged', async () => {
    await boards.publish('sales', 'private', 1);
    expect((await req('luis', 'GET', '/api/templates')).json.team).toEqual([]);
    expect((await req('ana', 'GET', '/api/dashboards/sales')).json.template).toBeNull();
    await boards.publish('sales', 'team', 1);
    expect((await req('luis', 'GET', '/api/templates')).json.team).toHaveLength(1);
    expect((await req('ana', 'DELETE', '/api/dashboards/sales/template')).json).toEqual({ name: 'sales', title: 'Sales', note: null });
    expect((await req('luis', 'GET', '/api/templates')).json.team).toEqual([]);
    const logged = await world.db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'dashboard.%template' ORDER BY id");
    expect(logged.map((l) => l.action)).toEqual(['dashboard.template', 'dashboard.untemplate']);
  });

  it('tells the creation assistant what it is good for', () => {
    const lines = wizardLines({ phase: 'plan', canSaveDatasets: true, start: 'template', template: { dashboard: 'sales', title: 'Sales', note: 'The weekly review.' } });
    expect(lines.join('\n')).toContain('What the team says the template is good for: "The weekly review."');
  });
});
