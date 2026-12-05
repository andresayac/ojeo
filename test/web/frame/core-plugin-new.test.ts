import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../web/frame/runtime';
import '../../../plugins/core/index.js';
import { charts, fakeEcharts, lastChart } from './fake-echarts';
import { draw, listen, page, send, source, text } from './harness';

/*
 * The core plugin's components for distributions, flows, time and people
 * (pt-treemap, pt-sankey, pt-scatter, pt-histogram, pt-heatmap, pt-calendar,
 * pt-timeline, pt-profile), and what pt-bar-chart, pt-table and pt-pivot
 * gained: shares of 100 %, bars and lights in cells, subtotals.
 */

const sheet = document.createElement('style');
sheet.textContent = ':root { --accent: #047857; }';
document.head.appendChild(sheet);

beforeEach(() => {
  listen();
  charts.length = 0;
  window.echarts = fakeEcharts;
});

afterEach(() => {
  send({ type: 'select-mode', on: false });
  vi.restoreAllMocks();
});

function show(html: string, data: Record<string, unknown>) {
  draw(`<section data-block="b">${html}</section>`, { data });
  return page()!.querySelector<HTMLElement>('.pt-component')!;
}

const FAILED = 'This component failed to draw: ';
const rowsOf = (el: Element, selector: string) => Array.from(el.querySelectorAll(selector)).map((tr) => Array.from(tr.children).map(text));
const aria = () => lastChart().getDom().getAttribute('aria-label') ?? '';

describe('pt-bar-chart with percent', () => {
  const channels = source({ month: 'String', web: 'Int32', store: 'Int32' }, [
    ['Oct', 30, 70],
    ['Nov', 50, 50],
    ['Dec', 0, 0],
  ]);

  it('stacks each category to 100 % and tells each share with its amount', () => {
    show('<pt-bar-chart data="channels" x="month" y="web, store" labels="Web, Store" percent format="int"></pt-bar-chart>', { channels });
    const o = lastChart().option;
    expect(o.series.map((s: { stack: string; data: unknown[] }) => [s.stack, s.data])).toEqual([
      ['total', [0.3, 0.5, null]],
      ['total', [0.7, 0.5, null]],
    ]);
    expect(o.yAxis.max).toBe(1);
    expect(o.yAxis.axisLabel.formatter(0.5)).toBe('50.0%');
    const tip = o.tooltip.formatter([
      { dataIndex: 0, seriesIndex: 0, seriesName: 'Web', value: 0.3, marker: '' },
      { dataIndex: 0, seriesIndex: 1, seriesName: 'Store', value: 0.7, marker: '' },
    ]);
    expect(tip).toBe('Oct<br>Web: 30.0% · 30<br>Store: 70.0% · 70');
  });

  it('is plain bars with one series', () => {
    show('<pt-bar-chart data="channels" x="month" y="web" percent></pt-bar-chart>', { channels });
    expect(lastChart().option.series[0].data).toEqual([30, 50, 0]);
    expect(lastChart().option.yAxis.max).toBeUndefined();
  });
});

describe('pt-table with bars and lights', () => {
  const stores = source({ store: 'String', sales: 'Int32', margin: 'Float64' }, [
    ['North', 200, 0.32],
    ['South', 100, 0.2],
    ['East', -50, 0.05],
  ]);

  it('draws a bar against the largest value, and a light with a shape and a word', () => {
    const el = show('<pt-table data="stores" bars="sales" lights="margin:up:0.3:0.15" formats="margin:ratio"></pt-table>', { stores });
    const widths = Array.from(el.querySelectorAll<HTMLElement>('.pt-cell-bar > span')).map((s) => s.style.width);
    expect(widths).toEqual(['100%', '50%', '25%']);
    expect(el.querySelectorAll('.pt-cell-bar.neg')).toHaveLength(1);
    expect(rowsOf(el, 'tbody tr').map((r) => r[1])).toEqual(['200', '100', '-50']);
    const lights = Array.from(el.querySelectorAll('.pt-light')).map((l) => [l.className, l.getAttribute('aria-label'), l.textContent]);
    expect(lights).toEqual([
      ['pt-light good', 'On target', '●'],
      ['pt-light warn', 'Watch', '▲'],
      ['pt-light bad', 'Off target', '■'],
    ]);
  });

  it('reads lower as better with down, and says what is wrong with a rule', () => {
    const cost = source({ c: 'String', cpl: 'Float64' }, [['a', 10], ['b', 30], ['c', 50]]);
    const el = show('<pt-table data="cost" lights="cpl:down:20:35"></pt-table>', { cost });
    expect(Array.from(el.querySelectorAll('.pt-light')).map((l) => l.classList[1])).toEqual(['good', 'warn', 'bad']);
    const bad = show('<pt-table data="cost" lights="cpl:sideways:1:2"></pt-table>', { cost });
    expect(text(bad)).toContain(FAILED + 'lights: "cpl:sideways:1:2" is not valid');
  });
});

describe('pt-pivot with subtotals', () => {
  const sales = source({ region: 'String', city: 'String', month: 'String', revenue: 'Int32' }, [
    ['North', 'Bilbao', 'Oct', 10],
    ['South', 'Sevilla', 'Oct', 5],
    ['North', 'León', 'Oct', 20],
    ['North', 'Bilbao', 'Nov', 30],
    ['South', 'Málaga', 'Nov', 50],
  ]);

  it('keeps the rows of each first value together, each block with its subtotal', () => {
    const el = show('<pt-pivot data="sales" rows="region, city" columns="month" value="revenue" subtotals format="int"></pt-pivot>', { sales });
    expect(rowsOf(el, 'tbody tr')).toEqual([
      ['North', 'Bilbao', '10', '30', '40'],
      ['North', 'León', '20', '', '20'],
      ['Subtotal North', '30', '30', '60'],
      ['South', 'Sevilla', '5', '', '5'],
      ['South', 'Málaga', '', '50', '50'],
      ['Subtotal South', '5', '50', '55'],
    ]);
    expect(el.querySelector('tr.pt-pivot-subtotal th')!.getAttribute('colspan')).toBe('2');
  });

  it('orders the blocks by their total when sorted by total', () => {
    const el = show('<pt-pivot data="sales" rows="region, city" columns="month" value="revenue" subtotals sort="total" format="int"></pt-pivot>', { sales });
    expect(rowsOf(el, 'tbody tr.pt-pivot-subtotal').map((r) => r[0])).toEqual(['Subtotal North', 'Subtotal South']);
    expect(rowsOf(el, 'tbody tr')[0]![1]).toBe('Bilbao');
  });
});

describe('pt-treemap', () => {
  const products = source({ category: 'String', product: 'String', revenue: 'Int32' }, [
    ['Home', 'Lamp', 40],
    ['Home', 'Chair', 60],
    ['Toys', 'Ball', 30],
    ['Toys', 'Ball', 10],
    ['Toys', 'Kite', -5],
  ]);

  it('nests products in their category, with areas from positive amounts only', () => {
    show('<pt-treemap data="products" parent="category" group="product" value="revenue" format="int" title="Revenue"></pt-treemap>', { products });
    const [series] = lastChart().option.series;
    expect(series.type).toBe('treemap');
    const tree = series.data.map((n: { name: string; value: number; children: { name: string; value: number }[] }) => [n.name, n.value, n.children.map((c) => [c.name, c.value])]);
    expect(tree).toEqual([
      ['Home', 100, [['Chair', 60], ['Lamp', 40]]],
      ['Toys', 40, [['Ball', 40]]],
    ]);
    expect(series.label.formatter({ name: 'Chair', value: 60 })).toBe('Chair\n60');
    expect(lastChart().option.tooltip.formatter({ name: 'Chair', value: 60, treePathInfo: [{ name: '' }, { name: 'Home' }, { name: 'Chair' }] })).toBe('Home · Chair<br>60 · 42.9%');
    expect(aria()).toMatch(/^Treemap: Revenue\. 2 groups; the largest: Home 100 \(71\.4%\), Toys 40/);
  });

  it('puts the smallest together past its limit', () => {
    const many = source({ k: 'String', v: 'Int32' }, Array.from({ length: 6 }, (_, i) => [`k${i}`, 60 - i * 10]));
    show('<pt-treemap data="many" group="k" value="v" limit="4"></pt-treemap>', { many });
    expect(lastChart().option.series[0].data.map((n: { name: string; value: number }) => [n.name, n.value])).toEqual([
      ['k0', 60],
      ['k1', 50],
      ['k2', 40],
      ['Other', 60],
    ]);
  });
});

describe('pt-sankey', () => {
  it('adds up the flows of each pair of stages, from the first stage to the last', () => {
    const flows = source({ a: 'String', b: 'String', n: 'Int32' }, [
      ['Web', 'Lead', 100],
      ['Ads', 'Lead', 50],
      ['Lead', 'Sale', 30],
      ['Lead', 'Lost', 120],
      ['Web', 'Lead', 20],
      ['Lead', 'Lead', 9],
    ]);
    show('<pt-sankey data="flows" from="a" to="b" value="n" format="int"></pt-sankey>', { flows });
    const [series] = lastChart().option.series;
    expect(series.data.map((d: { name: string }) => d.name)).toEqual(['Web', 'Lead', 'Ads', 'Sale', 'Lost']);
    expect(series.links).toEqual([
      { source: 'Web', target: 'Lead', value: 120 },
      { source: 'Ads', target: 'Lead', value: 50 },
      { source: 'Lead', target: 'Sale', value: 30 },
      { source: 'Lead', target: 'Lost', value: 120 },
    ]);
    expect(lastChart().option.tooltip.formatter({ dataType: 'edge', data: { source: 'Web', target: 'Lead', value: 120 } })).toBe('Web → Lead: 120');
    expect(lastChart().getDom().style.height).toBe('320px');
  });

  it('says why it cannot draw flows that go back to an earlier stage', () => {
    const loop = source({ a: 'String', b: 'String', n: 'Int32' }, [
      ['Lead', 'Call', 10],
      ['Call', 'Lead', 4],
    ]);
    const el = show('<pt-sankey data="loop" from="a" to="b" value="n"></pt-sankey>', { loop });
    expect(text(el)).toContain(FAILED + 'Some flows go back to an earlier stage');
  });
});

describe('pt-scatter', () => {
  const campaigns = source({ campaign: 'String', channel: 'String', spend: 'Float64', sales: 'Int32', leads: 'Int32' }, [
    ['<b>Spring</b>', 'Web', 1000, 40, 400],
    ['Summer', 'Web', 500, 10, 100],
    ['Autumn', 'Ads', 200, 12, 0],
  ]);

  it('draws one point per row, coloured by group, sized by a column, and tells each one as text', () => {
    show('<pt-scatter data="campaigns" x="spend" y="sales" label="campaign" series="channel" size="leads" x-format="int" format="int" x-label="Spend"></pt-scatter>', { campaigns });
    const o = lastChart().option;
    expect(o.series.map((s: { name: string; data: { value: number[] }[] }) => [s.name, s.data.map((d) => d.value)])).toEqual([
      ['Web', [[1000, 40], [500, 10]]],
      ['Ads', [[200, 12]]],
    ]);
    expect(o.xAxis.name).toBe('Spend');
    const size = (i: number, j: number) => o.series[i].symbolSize(null, { data: o.series[i].data[j] });
    expect(size(0, 0)).toBe(36);
    expect(size(1, 0)).toBe(6);
    expect(o.legend).toBeTruthy();
    // A name from the data is text, not markup.
    expect(o.tooltip.formatter({ data: o.series[0].data[0] })).toBe('<strong>&lt;b&gt;Spring&lt;/b&gt;</strong><br>Web<br>Spend: 1,000<br>sales: 40<br>leads: 400');
    expect(aria()).toBe('Scatter chart. 3 points of sales against Spend.');
  });
});

describe('pt-histogram', () => {
  it('counts values in ranges of a round width', () => {
    const orders = source({ amount: 'Float64' }, [[3], [7], [12], [18], [19], [25], [41], [null]]);
    show('<pt-histogram data="orders" value="amount" bins="4" format="int"></pt-histogram>', { orders });
    const o = lastChart().option;
    expect(o.xAxis.data).toEqual(['0 – 10', '10 – 20', '20 – 30', '30 – 40', '40 – 50']);
    expect(o.series[0].data).toEqual([2, 3, 1, 0, 1]);
    expect(o.tooltip.formatter([{ dataIndex: 1, value: 3 }])).toBe('10 – 20<br>3 rows · 42.9%');
    expect(aria()).toMatch(/7 values in 5 ranges, from 3 to 41; most in 10 – 20 \(3\)/);
  });
});

describe('pt-heatmap', () => {
  const calls = source({ hour: 'Int32', day: 'String', n: 'Int32' }, [
    [10, 'Mon', 5],
    [9, 'Mon', 2],
    [9, 'Tue', 8],
    [9, 'Mon', 1],
  ]);

  it('puts a cell per pair, numbers in order, its value in the cell and on a scale', () => {
    show('<pt-heatmap data="calls" x="hour" y="day" value="n" format="int"></pt-heatmap>', { calls });
    const o = lastChart().option;
    expect(o.xAxis.data).toEqual(['9', '10']);
    expect(o.yAxis.data).toEqual(['Mon', 'Tue']);
    expect(o.series[0].data.map((d: { value: number[] }) => d.value).sort()).toEqual([[0, 0, 3], [0, 1, 8], [1, 0, 5]].sort());
    expect(o.series[0].label.show).toBe(true);
    expect([o.visualMap.min, o.visualMap.max]).toEqual([3, 8]);
    // The darkest cell has light numbers.
    expect(o.series[0].data.find((d: { value: number[] }) => d.value[2] === 8).label.color).toBe('#ffffff');
    expect(aria()).toMatch(/2 rows by 2 columns, from 3 to 8; the highest in Tue · 9/);
  });
});

describe('pt-calendar', () => {
  it('shades each day of the range, in the language of the page', () => {
    const days = source({ day: 'Date', orders: 'Int32' }, [
      ['2026-11-02', 4],
      ['2026-11-03', 6],
      ['2026-11-02', 1],
    ]);
    draw('<section data-block="b"><pt-calendar data="days" date="day" value="orders" format="int"></pt-calendar></section>', { data: { days }, locale: 'es-ES' });
    const o = lastChart().option;
    expect(o.calendar.range).toEqual(['2026-11-02', '2026-11-03']);
    expect(o.calendar.dayLabel.firstDay).toBe(1);
    expect(o.calendar.monthLabel.nameMap[0]).toBe('ene');
    expect(o.series[0].data.map((d: { value: unknown[] }) => d.value)).toEqual([
      ['2026-11-02', 5],
      ['2026-11-03', 6],
    ]);
    expect(o.tooltip.formatter({ value: ['2026-11-03', 6], data: { rows: [] } })).toBe('martes, 3 de noviembre de 2026<br><strong>6</strong>');
  });

  it('shows the last 53 weeks of a longer range, and says so', () => {
    const long = source({ day: 'Date', n: 'Int32' }, [['2024-01-01', 1], ['2026-06-30', 2]]);
    const el = show('<pt-calendar data="long" date="day" value="n"></pt-calendar>', { long });
    expect(lastChart().option.calendar.range).toEqual(['2025-06-25', '2026-06-30']);
    expect(text(el.querySelector('.pt-chart-note'))).toBe('Showing the last 53 weeks of the data.');
  });
});

describe('pt-timeline', () => {
  const visits = source({ who: 'String', from: 'DateTime', to: 'DateTime', client: 'String', status: 'String' }, [
    ['Ana', '2026-12-01 09:00:00', '2026-12-01 11:00:00', 'Acme', 'Done'],
    ['Luis', '2026-12-01 10:00:00', '2026-12-01 12:30:00', 'Beta', 'Planned'],
    ['Ana', '2026-12-01 13:00:00', '2026-12-01 14:00:00', 'Gamma', 'Done'],
  ]);

  it('gives each person a lane, a bar per visit and a colour per status', () => {
    show('<pt-timeline data="visits" person="who" start="from" end="to" label="client" status="status" title="Visits"></pt-timeline>', { visits });
    const o = lastChart().option;
    expect(o.yAxis.data).toEqual(['Ana', 'Luis']);
    expect(o.xAxis.type).toBe('time');
    expect(o.series.map((s: { name: string; type: string; data: { value: number[] }[] }) => [s.name, s.type, s.data.length])).toEqual([
      ['Done', 'custom', 2],
      ['Planned', 'custom', 1],
    ]);
    const first = o.series[0].data[0];
    expect(first.value).toEqual([0, Date.UTC(2026, 11, 1, 9), Date.UTC(2026, 11, 1, 11)]);
    // Each bar runs from where its start is drawn to where its end is.
    const api = {
      value: (i: number) => first.value[i],
      coord: ([x, y]: [number, number]) => [x / 60000, y * 30],
      size: () => [0, 30],
      style: () => ({ fill: 'green' }),
    };
    const bar = o.series[0].renderItem({ coordSys: { x: 0, y: 0, width: 1e12, height: 1e6 } }, api);
    expect(bar.shape).toMatchObject({ width: 120, height: 30 * 0.56 });
    expect(o.tooltip.formatter({ data: first })).toMatch(/^<strong>Ana · Acme<\/strong><br>Dec 1, 09:00 AM – Dec 1, 11:00 AM<br>Done$/);
    expect(lastChart().getDom().style.height).toBe('160px');
  });
});

describe('pt-profile', () => {
  it('makes a card per row with its initials, a line under the name and its facts', () => {
    const agents = source({ agent: 'String', team: 'String', sales: 'Int32', rate: 'Float64' }, [
      ['Ana María López', 'North', 120, 0.12],
      ['Luis', 'South', 80, 0.08],
      ['Zoe', 'East', 10, 0.01],
    ]);
    const el = show('<pt-profile data="agents" name="agent" subtitle="team" fields="sales, rate" headers="Sales, Conversion" formats="rate:ratio" limit="2" title="Top agents"></pt-profile>', { agents });
    const cards = Array.from(el.querySelectorAll('.pt-profile'));
    expect(cards).toHaveLength(2);
    expect(text(cards[0]!.querySelector('.pt-avatar'))).toBe('AL');
    expect(text(cards[0]!.querySelector('.pt-profile-name'))).toBe('Ana María López');
    expect(text(cards[0]!.querySelector('.pt-profile-sub'))).toBe('North');
    expect(Array.from(cards[0]!.querySelectorAll('.pt-profile-fields > div')).map((d) => [text(d.querySelector('dt')), text(d.querySelector('dd'))])).toEqual([
      ['Sales', '120'],
      ['Conversion', '12.0%'],
    ]);
    expect(text(el.querySelector('.pt-chart-note'))).toBe('Showing 2 of 3.');
  });
});
