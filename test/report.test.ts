import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { Hono } from 'hono';
import { PluginRegistry } from '../src/plugins.js';
import { sourcesForTab, validateDashboard, type ValidationContext } from '../src/dashboards/validate.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { authenticate } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { toCsv } from '../src/http/csv.js';
import type { ParamDef } from '../src/params.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/** Tabs, detail lists, previous-period bindings and CSV downloads. */

const plugins = PluginRegistry.load(resolve('plugins'), () => undefined);
const date = (name: string) => ({ name, type: 'date', default: '2026-11-01' });

const ctx: ValidationContext = {
  datasets: new Map([
    [
      'by_campaign',
      {
        columns: ['campaign', 'campaign_ref', 'leads', 'contacted', 'spend', 'spend_prev'].map((name) => ({ name, type: 'String' })),
        parameters: [date('from'), date('to'), date('prev_from'), date('prev_to')] as ParamDef[],
      },
    ],
    [
      'lead_list',
      {
        columns: ['instance', 'lead_id', 'created', 'campaign', 'status'].map((name) => ({ name, type: 'String' })),
        parameters: [
          date('from'),
          date('to'),
          { name: 'campaign_ref', type: 'string', default: '' },
          { name: 'figure', type: 'string', default: '' },
          { name: 'stage', type: 'string', default: '' },
          { name: 'needed', type: 'string' },
          { name: 'brands', type: 'string[]', default: [] },
        ] as ParamDef[],
      },
    ],
  ]),
  components: plugins.components([]),
};

const period = '{{filters.period.from}}';
const good = () => ({
  title: 'Report',
  tabs: [
    { id: 'funnel', label: 'Funnel' },
    { id: 'google', label: 'Google' },
  ],
  filters: [
    { name: 'period', type: 'date_range', default: 'this_month' },
    { name: 'brand', type: 'list', tabs: ['funnel'], options: { data: 'campaigns', column: 'campaign' } },
  ],
  data: {
    campaigns: {
      dataset: 'by_campaign',
      label: 'Campaigns',
      params: { from: period, to: '{{filters.period.to}}', prev_from: '{{filters.period.previous_from}}', prev_to: '{{filters.period.previous_to}}' },
    },
    google: { dataset: 'by_campaign', params: { from: period } },
  },
  drill: {
    leads: { dataset: 'lead_list', label: 'Leads', params: { from: period, needed: 'x' }, inputs: ['campaign_ref', 'figure', 'stage'] },
  },
  html: `
<section data-block="Detail" data-tab="funnel">
  <table class="table"><tr data-each="r in campaigns">
    <td data-drill="leads" data-drill-figure="contacted" data-drill-campaign_ref="{{r.campaign_ref}}" data-drill-title="Contacted · {{r.campaign}}">{{r.contacted|num}}</td>
  </tr></table>
  <pt-table data="campaigns" drill="leads" drill-row="campaign_ref" drill-cells="leads:all, contacted:contacted" download="true" compare="spend:spend_prev:none"></pt-table>
  <pt-kpi label="Spend" data="campaigns" value="spend" aggregate="sum" compare="spend_prev" better="none" drill="leads" drill-set="figure:all"></pt-kpi>
  <p>Before: {{filters.period.previous_from|date}}</p>
</section>
<section data-block="Google" data-tab="google">
  <pt-line-chart data="google" x="campaign" y="spend" choices="spend:Spend:eur, leads:Leads:int"></pt-line-chart>
</section>`,
});

function errorsOf(doc: unknown): string[] {
  return validateDashboard(doc, ctx).errors;
}

describe('validation of tabs, detail lists and comparisons', () => {
  it('accepts a page that uses them all', () => {
    const r = validateDashboard(good(), ctx);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('asks every block for a declared tab', () => {
    const doc = good();
    doc.html = doc.html.replace(' data-tab="google"', '');
    expect(errorsOf(doc).join('\n')).toMatch(/say this block's tab with data-tab/);
    const other = good();
    other.html = other.html.replace('data-tab="google"', 'data-tab="bing"');
    expect(errorsOf(other).join('\n')).toMatch(/"bing" is not a declared tab/);
    const filter = good();
    filter.filters[1]!.tabs = ['bing'];
    expect(errorsOf(filter).join('\n')).toMatch(/tabs: "bing" is not a declared tab/);
  });

  it('checks detail lists against their dataset', () => {
    const unknown = good();
    unknown.drill.leads.dataset = 'nope';
    expect(errorsOf(unknown).join('\n')).toMatch(/Dataset "nope" does not exist/);
    const notParam = good();
    notParam.drill.leads.inputs = ['campaign_ref', 'figure', 'stage', 'colour'];
    expect(errorsOf(notParam).join('\n')).toMatch(/has no parameter "colour"/);
    const noDefault = good();
    noDefault.drill.leads.params = { from: period } as typeof noDefault.drill.leads.params;
    noDefault.drill.leads.inputs = ['campaign_ref', 'figure', 'stage', 'needed'];
    expect(errorsOf(noDefault).join('\n')).toMatch(/Input "needed" needs a default/);
    const twice = good();
    twice.drill.leads.inputs = ['campaign_ref', 'figure', 'stage', 'from'];
    expect(errorsOf(twice).join('\n')).toMatch(/both bound in params and listed in inputs/);
    // A list parameter is an input too: its values come one per line.
    const array = good();
    array.drill.leads.inputs = ['campaign_ref', 'figure', 'stage', 'brands'];
    expect(errorsOf(array)).toEqual([]);
  });

  it('checks the attributes that open detail lists', () => {
    const name = good();
    name.html = name.html.replace('<td data-drill="leads"', '<td data-drill="orders"');
    expect(errorsOf(name).join('\n')).toMatch(/data-drill="orders" is not a declared detail list/);
    const input = good();
    input.html = input.html.replace('data-drill-figure=', 'data-drill-colour=');
    expect(errorsOf(input).join('\n')).toMatch(/"colour" is not an input of detail list "leads"/);
    const alone = good();
    alone.html = alone.html.replace('<p>Before', '<p data-drill-title="x">Before');
    expect(errorsOf(alone).join('\n')).toMatch(/data-drill-title needs data-drill/);
    const component = good();
    component.html = component.html.replace('<pt-table data="campaigns" drill="leads"', '<pt-table data="campaigns" drill="orders"');
    expect(errorsOf(component).join('\n')).toMatch(/"orders" is not a declared detail list/);
  });

  it('knows which data each tab needs', () => {
    const doc = validateDashboard(good(), ctx).doc!;
    expect([...sourcesForTab(doc, 'funnel', ctx.components)!].sort()).toEqual(['campaigns']);
    expect([...sourcesForTab(doc, 'google', ctx.components)!].sort()).toEqual(['google']);
    expect([...sourcesForTab(doc, 'unknown', ctx.components)!]).toEqual(['campaigns']);
    expect(sourcesForTab({ ...doc, tabs: undefined }, 'google', ctx.components)).toBeNull();
  });
});

describe('detail lists and downloads at run time', () => {
  let world: World;
  let boards: Dashboards;
  let app: Hono;
  const range = { period: 'custom', 'period.from': '2026-11-01', 'period.to': '2026-11-22' };

  beforeAll(async () => {
    world = await buildWorld();
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    const ws = new Workspace(world.services, ana);
    await ws.saveDataset({
      name: 'by_campaign',
      sql: 'SELECT campaign, count() AS sales FROM orders WHERE day BETWEEN {from:Date} AND {to:Date} AND day >= {prev_from:Date} GROUP BY campaign',
      parameters: [date('from'), date('to'), date('prev_from')] as ParamDef[],
    });
    await ws.saveDataset({
      name: 'lead_list',
      sql: "SELECT campaign, count() AS sales FROM orders WHERE day >= {from:Date} AND ({campaign:String} = '' OR campaign = {campaign:String}) AND {figure:String} != 'x' AND (empty({campaigns:Array(String)}) OR campaign IN {campaigns:Array(String)}) GROUP BY campaign",
      parameters: [
        date('from'),
        { name: 'campaign', type: 'string', default: '' },
        { name: 'figure', type: 'string', default: '' },
        { name: 'campaigns', type: 'string[]', default: [] },
      ] as ParamDef[],
    });
    boards = new Dashboards(world.services, ana);
    const saved = await boards.save({
      name: 'report',
      source: 'mcp',
      doc: {
        title: 'Report',
        tabs: [
          { id: 'one', label: 'One' },
          { id: 'two', label: 'Two' },
        ],
        filters: [{ name: 'period', type: 'date_range', default: 'this_month' }],
        data: {
          first: { dataset: 'by_campaign', label: 'Sales by campaign', params: { from: period, to: '{{filters.period.to}}', prev_from: '{{filters.period.previous_from}}' } },
          second: { dataset: 'by_campaign', params: { from: '2026-01-01', to: '2026-01-31' } },
        },
        drill: { leads: { dataset: 'lead_list', label: 'Leads', params: { from: period }, inputs: ['campaign', 'figure', 'campaigns'] } },
        html: `<section data-block="A" data-tab="one"><pt-table data="first" drill="leads" drill-row="campaign" drill-cells="sales:all"></pt-table></section>
<section data-block="B" data-tab="two"><pt-kpi label="Sales" data="second" value="sales" aggregate="sum"></pt-kpi></section>`,
      },
    });
    expect(saved.status).toBe('created');
    app = createApp(world.services, { host: '127.0.0.1', locale: 'es-ES' }).app as unknown as Hono;
  });

  afterAll(async () => {
    await world?.db.close();
  });

  it('loads only the active tab, and binds the previous period', async () => {
    world.calls.length = 0;
    const one = await boards.data('report', 'draft', range, undefined, { tab: 'one' });
    expect(Object.keys(one.data)).toEqual(['first']);
    expect(world.calls.at(-1)?.options.params).toEqual({ from: '2026-11-01', to: '2026-11-22', prev_from: '2026-10-04' });
    const two = await boards.data('report', 'draft', range, undefined, { tab: 'two' });
    expect(Object.keys(two.data)).toEqual(['second']);
  });

  it('opens a detail list with the filters and the clicked inputs, and nothing else', async () => {
    world.calls.length = 0;
    const list = await boards.drill('report', 'draft', range, 'leads', { campaign: 'campaign_3', figure: 'all' });
    expect(list.label).toBe('Leads');
    expect(world.calls.at(-1)?.options.params).toEqual({ from: '2026-11-01', campaign: 'campaign_3', figure: 'all', campaigns: [] });
    expect(world.calls.at(-1)?.options.maxRows).toBeLessThanOrEqual(1000);
    await expect(boards.drill('report', 'draft', range, 'leads', { from: '2020-01-01' })).rejects.toThrow(/cannot be filtered by "from"/);
    await expect(boards.drill('report', 'draft', range, 'orders', {})).rejects.toThrow(/no detail list "orders"/);
  });

  it('fills a list parameter from an input with one value per line', async () => {
    world.calls.length = 0;
    await boards.drill('report', 'draft', range, 'leads', { campaigns: 'campaign_1\n campaign_2 \n\n' });
    expect(world.calls.at(-1)?.options.params).toMatchObject({ campaigns: ['campaign_1', 'campaign_2'] });
    // Empty: the whole list, as the dataset's default says.
    await boards.drill('report', 'draft', range, 'leads', { campaigns: '' });
    expect(world.calls.at(-1)?.options.params).toMatchObject({ campaigns: [] });
  });

  it('serves detail lists and CSV downloads over the web API', async () => {
    const login = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ana@demo.com', password: PASSWORD }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const get = (path: string) => app.request(`http://localhost${path}`, { headers: { host: 'localhost', cookie } });
    const switched = await app.request('http://localhost/api/me/team', {
      method: 'POST',
      headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', cookie },
      body: JSON.stringify({ team: 'demo/spain' }),
    });
    expect(switched.status).toBe(200);
    const q = 'version=draft&period=custom&period.from=2026-11-01&period.to=2026-11-22';

    const drill = await get(`/api/dashboards/report/drill/leads?${q}&in.campaign=campaign_1&in.figure=all`);
    expect(drill.status).toBe(200);
    expect((await drill.json()) as unknown).toMatchObject({ label: 'Leads', columns: [{ name: 'campaign' }, { name: 'sales' }] });
    expect((await get(`/api/dashboards/report/drill/leads?${q}&in.from=2020-01-01`)).status).toBe(400);
    expect((await get(`/api/dashboards/report/drill/nope?${q}`)).status).toBe(404);

    const csv = await get(`/api/dashboards/report/csv/first?${q}`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(csv.headers.get('content-disposition')).toMatch(/attachment; filename="report-Sales-by-campaign-\d{4}-\d{2}-\d{2}\.csv"/);
    const bytes = new Uint8Array(await csv.arrayBuffer());
    // The body starts with a byte order mark so Excel reads UTF-8.
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes).split('\r\n')[0]).toBe('campaign;sales');
    expect((await get(`/api/dashboards/report/csv/nope?${q}`)).status).toBe(404);
    expect((await get(`/api/dashboards/report/drill/leads/csv?${q}&in.figure=all`)).status).toBe(200);
  });
});

describe('CSV', () => {
  it('follows the locale and never lets a spreadsheet run formulas from the data', () => {
    const rows = [
      ['=HYPERLINK("x")', 1.5, null],
      ['a;b', -2, 'say "hi"'],
    ];
    const cols = [{ name: 'text' }, { name: 'n' }, { name: 'note' }];
    expect(toCsv(cols, rows, 'es-ES')).toBe('﻿text;n;note\r\n"\'=HYPERLINK(""x"")";1,5;\r\n"a;b";-2;"say ""hi"""\r\n');
    expect(toCsv(cols, rows, 'en-US')).toBe('﻿text,n,note\r\n"\'=HYPERLINK(""x"")",1.5,\r\na;b,-2,"say ""hi"""\r\n');
  });
});
