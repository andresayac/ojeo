import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { authenticate } from '../src/auth.js';
import { Dashboards } from '../src/dashboards/service.js';
import { dependentFilters, facetGroups, filterDependencies, validateDashboard, type ValidationContext } from '../src/dashboards/validate.js';
import type { ParamDef } from '../src/params.js';
import { PluginRegistry } from '../src/plugins.js';
import { Workspace } from '../src/workspace.js';
import { buildWorld, PASSWORD, type World } from './helpers.js';

/**
 * Filters that follow others (the cities of the chosen countries) and filters
 * that search: how pages declare them, and what the data gets.
 */

const plugins = PluginRegistry.load(resolve('plugins'), () => undefined);

const columns = [
  { name: 'campaign', type: 'String' },
  { name: 'sales', type: 'UInt64' },
];
const ctx: ValidationContext = {
  datasets: new Map([
    ['by_country', { columns, parameters: [{ name: 'countries', type: 'string[]', default: [] }] as ParamDef[] }],
    [
      'by_city',
      {
        columns,
        parameters: [
          { name: 'countries', type: 'string[]', default: [] },
          { name: 'cities', type: 'string[]', default: [] },
          { name: 'q', type: 'string', default: '' },
        ] as ParamDef[],
      },
    ],
  ]),
  components: plugins.components([]),
};

const page = {
  title: 'Sales',
  filters: [
    { name: 'country', type: 'list', label: 'Country', options: { data: 'countries', column: 'campaign' } },
    { name: 'city', type: 'list', label: 'City', options: { data: 'cities', column: 'campaign' } },
    { name: 'q', type: 'search', label: 'Customer', placeholder: 'Name or order' },
  ],
  data: {
    countries: { dataset: 'by_country' },
    // The cities of the chosen countries.
    cities: { dataset: 'by_city', params: { countries: '{{filters.country}}' } },
    sales: { dataset: 'by_city', params: { countries: '{{filters.country}}', cities: '{{filters.city}}', q: '{{filters.q}}' } },
  },
  html: '<section data-block="A"><pt-table data="sales"></pt-table></section>',
};

/** Countries counted within the chosen cities and cities within the chosen countries: facets. */
const facets = { ...page, data: { ...page.data, countries: { dataset: 'by_city', params: { cities: '{{filters.city}}' } } } };

describe('declaring them', () => {
  it('accepts a list whose choices read another filter, and a search bound to a text parameter', () => {
    expect(validateDashboard(page, ctx).errors).toEqual([]);
    expect([...filterDependencies(page as never)]).toEqual([['city', ['country']]]);
  });

  it('refuses a search bound to anything but text, or shown in the page', () => {
    const bound = (params: Record<string, string>) =>
      validateDashboard({ ...page, data: { ...page.data, sales: { dataset: 'by_city', params } } }, ctx).errors.join(' ');
    expect(bound({ cities: '{{filters.q}}' })).toMatch(/search filter feeds string parameters/);
    expect(bound({ q: '{{filters.q.from}}' })).toMatch(/is a search filter; bind it as \{\{filters.q\}\}/);
    const shown = validateDashboard({ ...page, html: '<section data-block="A">{{filters.q.from}}</section>' }, ctx).errors.join(' ');
    expect(shown).toMatch(/"filters.q" is a search filter/);
  });

  it('takes lists that read each other as facets, not levels: none follows another', () => {
    expect(validateDashboard(facets, ctx).errors).toEqual([]);
    expect(facetGroups(facets as never)).toEqual([['country', 'city']]);
    expect([...filterDependencies(facets as never)]).toEqual([]);
    expect(dependentFilters(facets as never)).toEqual([]);
    // A source that reads its own filter is neither.
    const self = { ...page, data: { ...page.data, countries: { dataset: 'by_country', params: { countries: '{{filters.country}}' } } } };
    expect(validateDashboard(self, ctx).errors).toEqual([]);
    expect(facetGroups(self as never)).toEqual([]);
  });

  it('keeps the levels below a group of facets', () => {
    const mixed = {
      filters: [
        { name: 'country', type: 'list', options: { data: 'countries', column: 'campaign' } },
        { name: 'brand', type: 'list', options: { data: 'brands', column: 'campaign' } },
        { name: 'city', type: 'list', options: { data: 'cities', column: 'campaign' } },
      ],
      data: {
        // Countries and brands are counted within each other; cities are those of the chosen countries.
        countries: { dataset: 'by_city', params: { cities: '{{filters.brand}}' } },
        brands: { dataset: 'by_city', params: { countries: '{{filters.country}}' } },
        cities: { dataset: 'by_city', params: { countries: '{{filters.country}}' } },
      },
    };
    expect(facetGroups(mixed as never)).toEqual([['country', 'brand']]);
    expect([...filterDependencies(mixed as never)]).toEqual([['city', ['country']]]);
    expect(dependentFilters(mixed as never).map((f) => f.name)).toEqual(['city']);
  });

  it('reads the levels in order, from the first down', () => {
    const three = {
      filters: [
        { name: 'district', type: 'list', options: { data: 'districts', column: 'campaign' } },
        { name: 'city', type: 'list', options: { data: 'cities', column: 'campaign' } },
        { name: 'country', type: 'list', options: { data: 'countries', column: 'campaign' } },
      ],
      data: {
        countries: { dataset: 'by_country' },
        cities: { dataset: 'by_city', params: { countries: '{{filters.country}}' } },
        districts: { dataset: 'by_city', params: { cities: '{{filters.city}}' } },
      },
    };
    expect(dependentFilters(three as never).map((f) => f.name)).toEqual(['city', 'district']);
  });

  it('keep a choice whose list only follows the period: a brand without sales then shows none, not every brand', () => {
    const byPeriod = {
      filters: [
        { name: 'period', type: 'date_range' },
        { name: 'brand', type: 'list', options: { data: 'brands', column: 'campaign' } },
      ],
      data: { brands: { dataset: 'by_city', params: { from: '{{filters.period.from}}' } } },
    };
    expect([...filterDependencies(byPeriod as never)]).toEqual([['brand', ['period']]]);
    expect(dependentFilters(byPeriod as never)).toEqual([]);
  });
});

describe('the data they give', () => {
  let world: World;
  let boards: Dashboards;
  beforeAll(async () => {
    world = await buildWorld();
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    const ws = new Workspace(world.services, ana);
    await ws.saveDataset({ name: 'by_country', sql: 'SELECT campaign, count() AS sales FROM orders WHERE empty({countries:Array(String)}) OR campaign IN {countries:Array(String)} GROUP BY campaign', parameters: [{ name: 'countries', type: 'string[]', default: [] }] });
    await ws.saveDataset({
      name: 'by_city',
      sql: 'SELECT campaign, count() AS sales FROM orders WHERE (empty({countries:Array(String)}) OR campaign IN {countries:Array(String)}) AND (empty({cities:Array(String)}) OR campaign IN {cities:Array(String)}) AND position(campaign, {q:String}) > 0 GROUP BY campaign',
      parameters: [
        { name: 'countries', type: 'string[]', default: [] },
        { name: 'cities', type: 'string[]', default: [] },
        { name: 'q', type: 'string', default: '' },
      ],
    });
    boards = new Dashboards(world.services, ana);
    await boards.save({ name: 'sales', doc: page, source: 'mcp' });
    await boards.save({ name: 'facets', doc: facets, source: 'mcp' });
  });
  afterAll(async () => {
    await world?.db.close();
  });

  it('leaves out a choice no longer among the choices, reads each source once, and passes the search on', async () => {
    world.calls.length = 0;
    // The fake database has campaign_0 to campaign_6: "gone" is a city of a country no longer chosen.
    const result = await boards.data('sales', 'draft', { country: 'campaign_1', city: ['campaign_2', 'gone'], q: '  fiber  ' });
    expect(result.filters).toMatchObject({ country: ['campaign_1'], city: ['campaign_2'], q: 'fiber' });
    const sales = world.calls.find((c) => c.options.params?.['q'] === 'fiber');
    expect(sales?.options.params).toEqual({ countries: ['campaign_1'], cities: ['campaign_2'], q: 'fiber' });
    // countries, cities (read once, for the choices and the page) and sales.
    expect(world.calls).toHaveLength(3);
    // Nothing searched is an empty text.
    const all = await boards.data('sales', 'draft', {});
    expect(all.filters['q']).toBe('');
  });

  it('keeps every choice of faceted lists: a combination without rows shows no data', async () => {
    world.calls.length = 0;
    const result = await boards.data('facets', 'draft', { country: 'campaign_1', city: ['campaign_2', 'gone'] });
    expect(result.filters).toMatchObject({ country: ['campaign_1'], city: ['campaign_2', 'gone'] });
    expect(world.calls.find((c) => c.options.params?.['q'] !== undefined)?.options.params).toEqual({ countries: ['campaign_1'], cities: ['campaign_2', 'gone'], q: '' });
  });

  it('tells the page which lists follow others, and none of the facets', async () => {
    const app = createApp(world.services, { host: '127.0.0.1', locale: 'en-US' }).app as unknown as Hono;
    let cookie = '';
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`http://localhost${path}`, {
        method,
        headers: { host: 'localhost', ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin: 'http://localhost', 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0]!;
      return (await res.json()) as { filter_deps?: Record<string, string[]> };
    };
    await req('POST', '/api/auth/login', { email: 'ana@demo.com', password: PASSWORD });
    await req('POST', '/api/me/team', { team: 'demo/spain' });
    expect((await req('GET', '/api/dashboards/sales?version=draft')).filter_deps).toEqual({ city: ['country'] });
    expect((await req('GET', '/api/dashboards/facets?version=draft')).filter_deps).toEqual({});
  });

  it('downloads a source with the same choices left out', async () => {
    world.calls.length = 0;
    await boards.sourceRows('sales', 'draft', { country: 'campaign_1', city: ['gone'] }, 'sales');
    expect(world.calls.at(-1)?.options.params).toEqual({ countries: ['campaign_1'], cities: [], q: '' });
  });
});
