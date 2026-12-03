import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { PluginRegistry } from '../src/plugins.js';
import { validateDashboard, type ValidationContext } from '../src/dashboards/validate.js';
import { Dashboards } from '../src/dashboards/service.js';
import { Workspace } from '../src/workspace.js';
import { authenticate } from '../src/auth.js';
import type { ParamDef } from '../src/params.js';
import { buildWorld, type World } from './helpers.js';

/** List filters, condition attributes, the breakdown tree and cached dashboard data. */

const plugins = PluginRegistry.load(resolve('plugins'), () => undefined);

const ctx: ValidationContext = {
  datasets: new Map([
    [
      'by_brand',
      {
        columns: [
          { name: 'brand', type: 'String' },
          { name: 'leads', type: 'UInt64' },
        ],
        parameters: [
          { name: 'from', type: 'date', default: '2026-11-01' },
          { name: 'brands', type: 'string[]', default: [] },
        ] as ParamDef[],
      },
    ],
  ]),
  components: plugins.components([]),
};

const base = {
  title: 'Funnel',
  filters: [
    { name: 'period', type: 'date_range', default: 'this_month' },
    { name: 'brand', type: 'list', label: 'Brand', options: { data: 'brands', column: 'brand', count: 'leads' } },
  ],
  data: { brands: { dataset: 'by_brand', params: { from: '{{filters.period.from}}', brands: '{{filters.brand}}' } } },
  html: '<section data-block="A"><pt-tree data="brands" levels="brand" value="leads" root="All"></pt-tree></section>',
};

describe('list filters', () => {
  it('accepts a list filter bound to a string[] parameter', () => {
    expect(validateDashboard(base, ctx).errors).toEqual([]);
  });

  it('checks how filters are bound', () => {
    const wrong = (params: Record<string, string>) =>
      validateDashboard({ ...base, data: { brands: { dataset: 'by_brand', params } } }, ctx).errors.join(' ');
    expect(wrong({ from: '{{filters.brand}}' })).toMatch(/list filter feeds string\[\] parameters/);
    expect(wrong({ brands: '{{filters.period.from}}' })).toMatch(/date range filter can only feed date parameters/);
    expect(wrong({ from: '{{filters.period}}' })).toMatch(/use \{\{filters.period.from\}\}/);
    expect(wrong({ brands: '{{filters.brand.from}}' })).toMatch(/bind it as \{\{filters.brand\}\}/);
  });

  it('checks the choices source and refuses list filters in text', () => {
    const doc = { ...base, filters: [base.filters[0], { ...base.filters[1], options: { data: 'brands', column: 'name' } }] };
    expect(validateDashboard(doc, ctx).errors.join(' ')).toMatch(/Column "name" is not in data source "brands"/);
    const text = { ...base, html: '<section data-block="A">{{filters.brand.from}}</section>' };
    expect(validateDashboard(text, ctx).errors.join(' ')).toMatch(/is a list filter/);
  });
});

describe('condition attributes', () => {
  const html = (h: string) => ({ ...base, html: `<section data-block="A">${h}</section>` });
  it('checks conditions against the columns of the data source', () => {
    expect(validateDashboard(html('<pt-table data="brands" highlight="leads == 0"></pt-table>'), ctx).errors).toEqual([]);
    expect(validateDashboard(html('<pt-table data="brands" highlight="sales == 0"></pt-table>'), ctx).errors.join(' ')).toMatch(
      /"sales" is not a column/,
    );
    expect(validateDashboard(html('<pt-table data="brands" highlight="leads ="></pt-table>'), ctx).errors.join(' ')).toMatch(
      /not a valid condition/,
    );
    expect(validateDashboard(html('<pt-table data="brands" chips="brand" details="brand:leads"></pt-table>'), ctx).errors).toEqual([]);
  });
});

describe('dashboard data', () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(async () => {
    await world.db.close();
  });

  it('binds list selections and reuses results until fresh is asked for', async () => {
    const ana = (await authenticate(world.db, world.tokens.anaSpain))!;
    await new Workspace(world.services, ana).saveDataset({
      name: 'by_brand',
      sql: 'SELECT campaign AS brand, count() AS leads FROM orders WHERE day >= {from:Date} AND (empty({brands:Array(String)}) OR campaign IN {brands:Array(String)}) GROUP BY brand',
      parameters: [
        { name: 'from', type: 'date', default: '2026-11-01' },
        { name: 'brands', type: 'string[]', default: [] },
      ],
    });
    const boards = new Dashboards(world.services, ana);
    const doc = {
      ...base,
      filters: [base.filters[0], { ...base.filters[1], options: { data: 'brands', column: 'campaign', count: 'sales' } }],
      html: '<section data-block="A"><pt-tree data="brands" levels="campaign" value="sales" root="All"></pt-tree></section>',
    };
    await boards.save({ name: 'funnel', doc, source: 'mcp' });

    world.calls.length = 0;
    const first = await boards.data('funnel', 'draft', { period: 'custom', 'period.from': '2026-11-01', 'period.to': '2026-11-30', brand: ['A', 'B'] });
    expect(first.filters['brand']).toEqual(['A', 'B']);
    expect(world.calls[0]?.options.params).toEqual({ from: '2026-11-01', brands: ['A', 'B'] });

    await boards.data('funnel', 'draft', { period: 'custom', 'period.from': '2026-11-01', 'period.to': '2026-11-30', brand: ['A', 'B'] });
    expect(world.calls).toHaveLength(1);

    await boards.data('funnel', 'draft', { period: 'custom', 'period.from': '2026-11-01', 'period.to': '2026-11-30', brand: ['A', 'B'] }, undefined, { fresh: true });
    expect(world.calls).toHaveLength(2);

    await boards.data('funnel', 'draft', { period: 'custom', 'period.from': '2026-11-01', 'period.to': '2026-11-30', brand: 'A' });
    expect(world.calls.at(-1)?.options.params).toEqual({ from: '2026-11-01', brands: ['A'] });
  });
});
