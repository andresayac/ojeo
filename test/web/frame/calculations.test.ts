import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../web/frame/runtime';
import '../../../plugins/core/index.js';
import { fakeEcharts, lastChart } from './fake-echarts';
import type { ComponentContext } from '../../../web/frame/runtime';
import { draw, listen, page, source, text } from './harness';

/*
 * Calculations in bindings ({{t.revenue / t.spend|dec2}}) and where on any
 * component: the rows it reads are only those that match, filtered by the
 * frame before the component draws.
 */

const seen: ComponentContext[] = [];
window.platform.defineComponent('pt-rows', {
  render(ctx) {
    seen.push(ctx);
    ctx.el.textContent = String(ctx.data()?.rows.length ?? 'none');
  },
});

const brands = source(
  { brand: 'String', is_total: 'UInt8', leads: 'UInt64', spend: 'Float64', sales: 'UInt64' },
  [
    ['', 1, 120, 600, 8],
    ['Yoigo', 0, 80, 400, 5],
    ['Simyo', 0, 40, 200, 3],
  ],
);

beforeEach(() => {
  listen();
  seen.length = 0;
});

afterEach(() => vi.restoreAllMocks());

describe('calculations in bindings', () => {
  it('work out figures with + - * / and parentheses, in the page’s format', () => {
    draw(
      `<section data-block="a">
        <p id="cpa">{{b.spend / b.sales|money0}}</p>
        <p id="rate">{{b.sales / b.leads * 100|dec1}} %</p>
        <p id="sum">{{(sum(b.leads) - b.leads) / 2|int}}</p>
        <p id="zero">{{b.spend / 0|num}}</p>
      </section>`,
      { data: { b: brands }, locale: 'es-ES', currency: 'EUR' },
    );
    expect(text(page()!.querySelector('#cpa'))).toBe('75 €');
    expect(text(page()!.querySelector('#rate'))).toBe('6,7 %');
    // sum(b.leads) counts every row, the total too; b.leads alone is the first row.
    expect(text(page()!.querySelector('#sum'))).toBe('60');
    expect(text(page()!.querySelector('#zero'))).toBe('–');
  });

  it('work in loops, with the row’s figures, and in styles as plain numbers', () => {
    draw(
      `<section data-block="a"><div data-each="r in b" data-if="r.is_total == 0" class="row">
        <span class="share" style="width: {{r.leads / 120 * 100}}%">{{r.brand}}: {{r.spend / r.sales|money0}}</span>
      </div></section>`,
      { data: { b: brands }, locale: 'en-US', currency: 'USD' },
    );
    const rows = Array.from(page()!.querySelectorAll<HTMLElement>('.share'));
    expect(rows.map((r) => text(r))).toEqual(['Yoigo: $80', 'Simyo: $67']);
    expect(rows[0]!.style.width).toMatch(/^66\.66/);
  });

  it('mark a figure worked out from a cut-off source', () => {
    draw('<section data-block="a"><p>{{sum(b.spend) / sum(b.sales)|num}}</p></section>', { data: { b: { ...brands, truncated: true } } });
    expect(page()!.querySelector('.pt-partial')).not.toBeNull();
  });
});

describe('where on any component', () => {
  it('gives the component only the rows that match; other sources and the frame’s own stay whole', () => {
    draw(
      `<section data-block="a">
        <pt-rows id="all" data="b"></pt-rows>
        <pt-rows id="brands" data="b" where="is_total == 0"></pt-rows>
        <pt-rows id="big" data="b" where="leads >= 80"></pt-rows>
        <pt-rows id="none" data="b" where="brand == 'Lowi'"></pt-rows>
      </section>`,
      { data: { b: brands } },
    );
    expect(['all', 'brands', 'big', 'none'].map((id) => text(page()!.querySelector(`#${id}`)))).toEqual(['3', '2', '2', '0']);
    const filtered = seen[1]!;
    expect(filtered.data()!.rows.map((r) => r['brand'])).toEqual(['Yoigo', 'Simyo']);
    // The same rows each time it asks, and only for its data: another attribute's source is not filtered.
    expect(filtered.data()).toBe(filtered.data());
    expect(filtered.data('compare')).toBeUndefined();
    expect(filtered.aggregate(filtered.data()!.rows.map((r) => r['leads']), 'sum')).toBe(120);
  });

  it('filters the core components’ charts and figures too', () => {
    window.echarts = fakeEcharts;
    draw(
      `<section data-block="a">
        <pt-kpi label="Leads" data="b" value="leads" aggregate="sum" format="int" where="is_total == 0"></pt-kpi>
        <pt-bar-chart data="b" x="brand" y="leads" where="is_total == 0"></pt-bar-chart>
      </section>`,
      { data: { b: brands } },
    );
    expect(text(page()!.querySelector('pt-kpi .kpi-value'))).toBe('120');
    // The total row is not a bar.
    const option = lastChart().option as { xAxis: { data: string[] } };
    expect(option.xAxis.data).toEqual(['Yoigo', 'Simyo']);
  });
});
