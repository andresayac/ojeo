import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PluginRegistry } from '../src/plugins.js';
import { splitBlocks, validateDashboard, type ValidationContext } from '../src/dashboards/validate.js';
import { sampleDashboard } from './helpers.js';

const plugins = PluginRegistry.load(resolve('plugins'), () => undefined);

const ctx = (enabled: string[] = []): ValidationContext => ({
  datasets: new Map([
    [
      'sales_by_campaign',
      {
        columns: [
          { name: 'campaign', type: 'String' },
          { name: 'sales', type: 'UInt64' },
        ],
        parameters: [{ name: 'from', type: 'date', default: '2026-11-01' }],
      },
    ],
  ]),
  components: plugins.components(enabled),
});

function errorsOf(html: string, extra: Record<string, unknown> = {}, enabled: string[] = []) {
  return validateDashboard({ ...sampleDashboard(), ...extra, html }, ctx(enabled)).errors;
}

describe('plugins', () => {
  it('loads the built-in plugin, the example and the maps', () => {
    expect(plugins.list().map((p) => [p.name, p.builtin])).toEqual([
      ['core', true],
      ['excel', false],
      ['funnel', false],
      ['maps', false],
      ['sqlite', false],
      ['themes', false],
    ]);
    // Plugins without components (a format, a connector, themes) load no script in the frame.
    expect(plugins.scriptsFor(['excel', 'sqlite', 'themes'])).toEqual(['core']);
    expect([...plugins.components(['maps']).keys()]).toContain('pt-map');
    expect([...plugins.components([]).keys()]).toEqual(['pt-kpi', 'pt-bar-chart', 'pt-line-chart', 'pt-table', 'pt-tree', 'pt-combo-chart', 'pt-sparkline', 'pt-progress', 'pt-pivot', 'pt-treemap', 'pt-sankey', 'pt-scatter', 'pt-histogram', 'pt-heatmap', 'pt-calendar', 'pt-timeline', 'pt-profile']);
    expect([...plugins.components(['funnel']).keys()]).toContain('pt-funnel');
    expect(plugins.scriptsFor(['funnel'])).toEqual(['core', 'funnel']);
  });

  it('never serves files outside a plugin folder', () => {
    expect(plugins.file('core', 'index.js')).toBeDefined();
    expect(plugins.file('core', '../../package.json')).toBeUndefined();
    expect(plugins.file('missing', 'index.js')).toBeUndefined();
  });

  it('skips invalid manifests and reports why', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plugins-'));
    try {
      mkdirSync(join(dir, 'broken'));
      writeFileSync(join(dir, 'broken', 'plugin.json'), '{ "name": 1 }');
      mkdirSync(join(dir, 'misnamed'));
      writeFileSync(join(dir, 'misnamed', 'plugin.json'), JSON.stringify({ name: 'other', version: '1.0.0', entry: 'index.js', components: [] }));
      const messages: string[] = [];
      const registry = PluginRegistry.load(dir, (m) => messages.push(m));
      expect(registry.list()).toEqual([]);
      expect(messages.some((m) => m.includes('"broken" skipped'))).toBe(true);
      expect(messages.some((m) => m.includes('"misnamed" skipped'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('validateDashboard', () => {
  it('accepts a complete dashboard', () => {
    const r = validateDashboard(sampleDashboard(), ctx());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.blocks).toEqual(['Summary', 'By campaign', 'Detail']);
  });

  it('checks where money takes its currency from', () => {
    const block = (inner: string) => `<section data-block="A">${inner}</section>`;
    expect(errorsOf(block('<p data-each="r in sales">{{r.sales|money:r.campaign}}</p>'))).toEqual([]);
    expect(errorsOf(block('{{sales.sales|sum|money0:COP}} {{sales.sales|sum|money:sales.campaign}}'))).toEqual([]);
    expect(errorsOf(block('<p data-each="r in sales">{{r.sales|money:r.currency}}</p>'))[0]).toMatch(/Column "currency" is not in data source "sales"/);
    expect(errorsOf(block('{{sales.sales|money:campaign}}'))[0]).toMatch(/must be a column: money:r.currency/);
    expect(errorsOf(block('{{sales.sales|money:XYZW}}'))[0]).toMatch(/not a format/);
    expect(errorsOf(block('<pt-kpi label="Spend" data="sales" value="sales" format="money:campaign"></pt-kpi>'))).toEqual([]);
    expect(errorsOf(block('<pt-kpi label="Spend" data="sales" value="sales" format="money:CLP"></pt-kpi>'))).toEqual([]);
    expect(errorsOf(block('<pt-kpi label="Spend" data="sales" value="sales" format="money:currency"></pt-kpi>'))[0]).toMatch(/column "currency" is not in data source "sales"/);
    expect(errorsOf(block('<pt-kpi label="Spend" data="sales" value="sales" format="money:r.campaign"></pt-kpi>'))[0]).toMatch(/name the column/);
    expect(errorsOf(block('<pt-kpi label="Spend" data="sales" value="sales" format="int:EUR"></pt-kpi>'))[0]).toMatch(/is not a format/);
  });

  it('counts a data source that only feeds a list filter as used', () => {
    const doc = sampleDashboard();
    const withList = {
      ...doc,
      filters: [...doc.filters, { name: 'campaign', type: 'list', options: { data: 'choices', column: 'campaign' } }],
      data: { ...doc.data, choices: { dataset: 'sales_by_campaign' }, spare: { dataset: 'sales_by_campaign' } },
    };
    expect(validateDashboard(withList, ctx()).warnings).toEqual(['Data source "spare" is declared but not used.']);
  });

  it('requires blocks at the top level', () => {
    expect(errorsOf('<p>Hello</p>')[0]).toMatch(/Top-level <p>/);
    expect(errorsOf('Loose text')[0]).toMatch(/Text outside a block/);
    expect(errorsOf('<section data-block="A"></section><section data-block="A"></section>')[0]).toMatch(/Two blocks are named "A"/);
    expect(errorsOf('<section data-block="A" data-width="wide"></section>')[0]).toMatch(/data-width must be one of/);
  });

  it('rejects code, links and unknown attributes', () => {
    const block = (inner: string) => `<section data-block="A">${inner}</section>`;
    expect(errorsOf(block('<script>alert(1)</script>'))[0]).toMatch(/cannot contain code/);
    expect(errorsOf(block('<a href="https://x">x</a>'))[0]).toMatch(/Links are not supported/);
    expect(errorsOf(block('<img src="x" onerror="alert(1)">'))[0]).toMatch(/Images are not supported/);
    expect(errorsOf(block('<div onclick="alert(1)">x</div>'))[0]).toMatch(/Event handlers/);
    expect(errorsOf(block('<div id="x">x</div>'))[0]).toMatch(/attribute "id" is not allowed/);
    expect(errorsOf(block('<div style="position: fixed">x</div>'))[0]).toMatch(/"position" is not allowed/);
    expect(errorsOf(block('<style>body{}</style>'))[0]).toMatch(/<style> elements are not allowed/);
  });

  it('checks bindings against data sources and columns', () => {
    const block = (inner: string) => `<section data-block="A">${inner}</section>`;
    expect(errorsOf(block('{{sales.revenue}}'))[0]).toMatch(/Column "revenue" is not in data source "sales"/);
    expect(errorsOf(block('{{orders.sales}}'))[0]).toMatch(/"orders" is not a data source/);
    expect(errorsOf(block('{{sales.sales|cash}}'))[0]).toMatch(/Unknown "cash"/);
    expect(errorsOf(block('{{filters.month.from}}'))[0]).toMatch(/not a declared filter/);
    expect(errorsOf(block('<p data-each="r in sales">{{r.sales|sum}}</p>'))[0]).toMatch(/Aggregates work on a whole data source/);
    expect(errorsOf(block('<p data-if="r.sales > 3">x</p>'))[0]).toMatch(/"r" is not a data source or loop variable/);
    expect(errorsOf(block('<p data-when="sales.sales > 3">x</p>'))[0]).toMatch(/needs data-when-style/);
    expect(errorsOf(block('<p data-if="alert(1)">x</p>'))[0]).toMatch(/not a valid condition/);
  });

  it('checks components and their attributes', () => {
    const block = (inner: string) => `<section data-block="A">${inner}</section>`;
    expect(errorsOf(block('<pt-bar-chart data="sales" x="campaign"></pt-bar-chart>'))[0]).toMatch(/needs the attribute y/);
    expect(errorsOf(block('<pt-bar-chart data="sales" x="campaign" y="revenue"></pt-bar-chart>'))[0]).toMatch(/column "revenue" is not in data source "sales"/);
    expect(errorsOf(block('<pt-bar-chart data="sales" x="campaign" y="sales" orientation="diagonal"></pt-bar-chart>'))[0]).toMatch(/must be one of: vertical, horizontal/);
    expect(errorsOf(block('<pt-bar-chart data="sales" x="campaign" y="sales" height="5"></pt-bar-chart>'))[0]).toMatch(/between 160 and 800/);
    expect(errorsOf(block('<pt-bar-chart data="sales" x="campaign" y="sales" colour="red"></pt-bar-chart>'))[0]).toMatch(/has no attribute "colour"/);
    expect(errorsOf(block('<pt-kpi label="x" data="sales" value="sales">text</pt-kpi>'))[0]).toMatch(/draws itself/);
  });

  it('checks the charts of distributions, flows, time and people like any component', () => {
    const block = (inner: string) => `<section data-block="A">${inner}</section>`;
    const fine = [
      '<pt-bar-chart data="sales" x="campaign" y="sales, sales" percent></pt-bar-chart>',
      '<pt-table data="sales" bars="sales" lights="sales:up:30:10"></pt-table>',
      '<pt-pivot data="sales" rows="campaign, campaign" columns="campaign" value="sales" subtotals></pt-pivot>',
      '<pt-treemap data="sales" parent="campaign" group="campaign" value="sales" format="int" limit="10"></pt-treemap>',
      '<pt-sankey data="sales" from="campaign" to="campaign" value="sales" height="360"></pt-sankey>',
      '<pt-scatter data="sales" x="sales" y="sales" label="campaign" series="campaign" size="sales" x-format="int" x-label="Sales"></pt-scatter>',
      '<pt-histogram data="sales" value="sales" bins="10" label="Sales"></pt-histogram>',
      '<pt-heatmap data="sales" x="campaign" y="campaign" value="sales" aggregate="avg" max-x="12"></pt-heatmap>',
      '<pt-calendar data="sales" date="campaign" value="sales" aggregate="count"></pt-calendar>',
      '<pt-timeline data="sales" person="campaign" start="campaign" end="campaign" label="campaign" status="campaign" max-people="10"></pt-timeline>',
      '<pt-profile data="sales" name="campaign" subtitle="campaign" fields="sales" headers="Sales" formats="sales:int" limit="6"></pt-profile>',
    ];
    for (const html of fine) expect(errorsOf(block(html)), html).toEqual([]);
    expect(errorsOf(block('<pt-treemap data="sales" value="sales"></pt-treemap>'))[0]).toMatch(/needs the attribute group/);
    expect(errorsOf(block('<pt-sankey data="sales" from="campaign" to="stage" value="sales"></pt-sankey>'))[0]).toMatch(/column "stage" is not in data source "sales"/);
    expect(errorsOf(block('<pt-histogram data="sales" value="sales" bins="500"></pt-histogram>'))[0]).toMatch(/between 2 and 60/);
    expect(errorsOf(block('<pt-heatmap data="sales" x="campaign" y="campaign" value="sales" aggregate="median"></pt-heatmap>'))[0]).toMatch(/must be one of/);
    expect(errorsOf(block('<pt-table data="sales" bars="revenue"></pt-table>'))[0]).toMatch(/column "revenue" is not in data source "sales"/);
    expect(errorsOf(block('<pt-profile data="sales" name="campaign" fields="phone"></pt-profile>'))[0]).toMatch(/column "phone" is not in data source "sales"/);
  });

  it('checks the combined chart, the figure with trend, progress and the pivot table like any component', () => {
    const block = (inner: string) => `<section data-block="A">${inner}</section>`;
    const fine = [
      '<pt-combo-chart data="sales" x="campaign" bars="sales" lines="sales" format="num" line-format="pct"></pt-combo-chart>',
      '<div class="kpis"><pt-sparkline label="Sales" data="sales" x="campaign" y="sales" aggregate="sum" better="up" area></pt-sparkline></div>',
      '<pt-progress label="Sales" data="sales" value="sales" target="500" better="down"></pt-progress>',
      '<pt-progress data="sales" by="campaign" value="sales" goal="sales" goal-aggregate="sum"></pt-progress>',
      '<pt-pivot data="sales" rows="campaign" columns="campaign" value="sales" sort="total" heat max-columns="12"></pt-pivot>',
    ];
    for (const html of fine) expect(errorsOf(block(html)), html).toEqual([]);
    expect(errorsOf(block('<pt-combo-chart data="sales" x="campaign" bars="sales"></pt-combo-chart>'))[0]).toMatch(/needs the attribute lines/);
    expect(errorsOf(block('<pt-combo-chart data="sales" x="campaign" bars="revenue" lines="sales"></pt-combo-chart>'))[0]).toMatch(/column "revenue" is not in data source "sales"/);
    expect(errorsOf(block('<pt-sparkline label="x" data="sales" x="campaign" y="sales" aggregate="median"></pt-sparkline>'))[0]).toMatch(/must be one of/);
    expect(errorsOf(block('<pt-progress data="sales" value="sales" goal="budget"></pt-progress>'))[0]).toMatch(/column "budget" is not in data source "sales"/);
    expect(errorsOf(block('<pt-pivot data="sales" rows="campaign" columns="month" value="sales"></pt-pivot>'))[0]).toMatch(/column "month" is not in data source "sales"/);
    expect(errorsOf(block('<pt-pivot data="sales" rows="campaign" columns="campaign" value="sales" max-columns="500"></pt-pivot>'))[0]).toMatch(/between 1 and 60/);
  });

  it('only allows components of enabled plugins', () => {
    const html = '<section data-block="A"><pt-funnel data="sales" stage="campaign" value="sales"></pt-funnel></section>';
    expect(errorsOf(html)[0]).toMatch(/<pt-funnel> is not available to this team/);
    expect(errorsOf(html, {}, ['funnel'])).toEqual([]);
  });

  it('checks data sources and filter bindings', () => {
    const html = '<section data-block="A">{{sales.sales}}</section>';
    expect(errorsOf(html, { data: { sales: { dataset: 'nope' } } })[0]).toMatch(/Dataset "nope" does not exist/);
    expect(errorsOf(html, { data: { sales: { dataset: 'sales_by_campaign', params: { since: '2026-01-01' } } } })[0]).toMatch(/no parameter "since"/);
    expect(errorsOf(html, { data: { sales: { dataset: 'sales_by_campaign', params: { from: 'yesterday' } } } })[0]).toMatch(/must be a date/);
    expect(errorsOf(html, { data: { sales: { dataset: 'sales_by_campaign', params: { from: '{{filters.month.from}}' } } } })[0]).toMatch(/not declared in "filters"/);
  });

  it('rejects documents with the wrong shape', () => {
    const r = validateDashboard({ title: '', html: 3 }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/title/);
  });

  it('splits a page into blocks with their exact source', () => {
    const html = '<section data-block="A">a</section>\n<section data-block="B"><p>b</p></section>';
    const blocks = splitBlocks(html);
    expect(blocks.map((b) => b.name)).toEqual(['A', 'B']);
    expect(html.slice(blocks[1]!.start, blocks[1]!.end)).toBe('<section data-block="B"><p>b</p></section>');
  });
});

describe('calculations and row filters', () => {
  it('checks every figure of a calculation, as a binding of its own', () => {
    const ok = (html: string) => errorsOf(`<section data-block="A">${html}</section>`);
    expect(ok('<p>{{sales.sales / sales.sales * 100|dec1}}</p>')).toEqual([]);
    expect(ok('<p>{{sum(sales.sales) / count(sales.campaign)|num}}</p>')).toEqual([]);
    expect(ok('<table class="table"><tr data-each="r in sales"><td>{{r.sales / 2|int}}</td></tr></table>')).toEqual([]);
    expect(ok('<div style="width: {{sales.sales / 10}}%"></div>')).toEqual([]);
    expect(ok('<p>{{sales.sales / sales.spend|dec2}}</p>')).toEqual([expect.stringContaining('Column "spend" is not in data source "sales"')]);
    expect(ok('<p>{{sales.sales / orders.total}}</p>')).toEqual([expect.stringContaining('"orders" is not a data source or loop variable here')]);
    expect(ok('<p>{{filters.period.from - 1}}</p>')).toEqual([expect.stringContaining('filters.period is a date')]);
    expect(ok('<p>{{sales.sales / }}</p>')).toEqual([expect.stringContaining('cannot be read')]);
    // An aggregate needs a whole data source, not a loop's row.
    expect(ok('<table class="table"><tr data-each="r in sales"><td>{{sum(r.sales) / 2}}</td></tr></table>')).toEqual([expect.stringContaining('not on a loop variable')]);
  });

  it('lets every component that reads data take where, checked against its columns', () => {
    const ok = (html: string) => errorsOf(`<section data-block="A">${html}</section>`);
    expect(ok('<pt-bar-chart data="sales" x="campaign" y="sales" where="campaign != \'TOTAL\'"></pt-bar-chart>')).toEqual([]);
    expect(ok('<pt-kpi label="Sales" data="sales" value="sales" where="sales > 0"></pt-kpi>')).toEqual([]);
    // pt-table has its own where: the same rule.
    expect(ok('<pt-table data="sales" where="sales > 0"></pt-table>')).toEqual([]);
    expect(ok('<pt-bar-chart data="sales" x="campaign" y="sales" where="is_total == 0"></pt-bar-chart>')).toEqual([
      expect.stringContaining('"is_total" is not a column of data source "sales"'),
    ]);
    expect(ok('<pt-bar-chart data="sales" x="campaign" y="sales" where="total"></pt-bar-chart>')).toEqual([expect.stringContaining('is not a valid condition')]);
    // An unknown attribute is still refused, and the message names where among the generic ones.
    expect(ok('<pt-bar-chart data="sales" x="campaign" y="sales" filter="x"></pt-bar-chart>')).toEqual([expect.stringMatching(/has no attribute "filter".*\(plus class, style, data-if, data-if-off, where\)/)]);
  });
});
