import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../web/frame/runtime';
import type { ComponentContext } from '../../../web/frame/runtime';
import { click, draw, key, listen, page, send, sent, source, text } from './harness';

/*
 * The runtime inside the sandboxed dashboard frame: how it talks with the parent
 * page, how it turns a template and its data into a page, and how it hands
 * components their data. Plugins are tested in their own files.
 */

/** A component for these tests: what it does is set by each test. */
let behave: (ctx: ComponentContext) => void | (() => void) = () => undefined;
const contexts: ComponentContext[] = [];
window.platform.defineComponent('pt-probe', {
  render(ctx) {
    contexts.push(ctx);
    return behave(ctx);
  },
});

const last = () => contexts.at(-1)!;

beforeEach(() => {
  listen();
  contexts.length = 0;
  behave = () => undefined;
});

afterEach(() => {
  // Modes outlive a drawing: each test starts out of them.
  send({ type: 'select-mode', on: false });
  send({ type: 'edit-mode', on: false });
  send({ type: 'select-clear' });
  vi.restoreAllMocks();
});

describe('messages from the parent', () => {
  it('draws only what the parent window sends, and says when it is drawn', () => {
    draw('<section data-block="a"><p>Hello</p></section>');
    expect(text(page())).toBe('Hello');
    expect(sent('rendered')).toHaveLength(1);

    // Another window (a page the frame itself opened, say) is not listened to.
    send({ type: 'render', html: '<section data-block="a"><p>Other</p></section>' }, null);
    send({ type: 'render', html: 42 });
    send({ type: 'nonsense' });
    send(null);
    expect(text(page())).toBe('Hello');
    expect(sent('rendered')).toHaveLength(1);
  });

  it('reports a drawing that fails instead of leaving the page half drawn', () => {
    draw('<section data-block="a"><p>{{s.n}}</p></section>', { data: { s: { columns: null, rows: [], truncated: false } } });
    expect(sent('rendered')).toHaveLength(0);
    expect(sent('error')).toEqual([{ type: 'error', message: expect.any(String) }]);
  });

  it('keeps only sections that are blocks, of the tab on screen, with a known width', () => {
    draw(
      `<section data-block="one" data-width="half"><p>One</p></section>
       <section data-block="two" data-width="huge" data-tab="b"><p>Two</p></section>
       <section data-block="three" data-tab="a"><p>Three</p></section>
       <div data-block="four"><p>Four</p></div>
       <section><p>No name</p></section>`,
      { tab: 'b' },
    );
    const blocks = Array.from(page()!.children) as HTMLElement[];
    expect(blocks.map((b) => b.dataset['block'])).toEqual(['two']);
    expect(blocks[0]!.dataset['width']).toBe('full');
    expect(blocks[0]!.classList.contains('pt-block')).toBe(true);

    draw('<section data-block="one" data-width="half"><p>One</p></section><section data-block="two" data-width="huge"></section>');
    expect(Array.from(page()!.children).map((b) => (b as HTMLElement).dataset['width'])).toEqual(['half', 'full']);
  });

  it('sets the language, the theme and the look of the page', () => {
    draw('<section data-block="a"></section>', { locale: 'es-CO', theme: 'dark', look: { format: 'report', density: 'compact', accent: 'violet' } });
    const root = document.documentElement;
    expect(root.lang).toBe('es-CO');
    expect(root.dataset['theme']).toBe('dark');
    expect(root.dataset['format']).toBe('report');
    expect(root.dataset['density']).toBe('compact');
    expect(root.style.getPropertyValue('--accent')).toBe('#b4a0ff');

    // Unknown values fall back to the defaults, and the default accent is the style sheet's own.
    draw('<section data-block="a"></section>', { locale: '', theme: 'neon', look: { format: 'poster', accent: 'gold' } });
    expect(root.lang).toBe('en-US');
    expect(root.dataset['theme']).toBe('light');
    expect(root.dataset['format']).toBe('panel');
    expect(root.dataset['density']).toBe('comfortable');
    expect(root.style.getPropertyValue('--accent')).toBe('');
  });

  it("draws the page in its design system: colors, type, corners, cards and tables, and the charts in its palette", () => {
    const design = { accent: '#1d4ed8', palette: ['#1d4ed8', '#ea580c', '#0d9488'], font: 'serif', display: 'body', radius: 12, cards: 'shadow', tables: 'stripes' };
    const root = document.documentElement;
    draw('<section data-block="a"><pt-probe></pt-probe></section>', { design });
    expect(root.style.getPropertyValue('--accent')).toBe('#1d4ed8');
    expect(root.style.getPropertyValue('--radius')).toBe('12px');
    expect(root.style.getPropertyValue('--font')).toContain('Georgia');
    expect(root.style.getPropertyValue('--display')).toBe(root.style.getPropertyValue('--font'));
    expect([root.style.getPropertyValue('--s1'), root.style.getPropertyValue('--s4')]).toEqual(['#1d4ed8', '#1d4ed8']);
    expect([root.dataset['cards'], root.dataset['tables']]).toEqual(['shadow', 'stripes']);
    expect(last().theme.series).toEqual(['#1d4ed8', '#ea580c', '#0d9488']);

    // The page's own accent goes over the system's, emerald too; the dark theme gets the system's dark shades.
    draw('<section data-block="a"><pt-probe></pt-probe></section>', { design, look: { accent: 'emerald' }, theme: 'dark' });
    expect(root.style.getPropertyValue('--accent')).toBe('#34d399');
    expect(last().theme.series[0]).not.toBe('#1d4ed8');

    // Without a design system: the style sheet's own, and the platform's palette.
    draw('<section data-block="a"><pt-probe></pt-probe></section>', {});
    expect(root.style.getPropertyValue('--radius')).toBe('');
    expect(root.style.getPropertyValue('--s1')).toBe('');
    expect([root.dataset['cards'], root.dataset['tables']]).toEqual(['border', 'lines']);
    expect(last().theme.series[0]).toBe('#257de0');
  });

  it('marks the blocks the assistant changed and asks the parent to bring the first into view', () => {
    draw('<section data-block="a"></section><section data-block="b"></section>', { highlight: ['b'] });
    const [a, b] = Array.from(page()!.children) as HTMLElement[];
    expect(a!.classList.contains('pt-changed')).toBe(false);
    expect(b!.classList.contains('pt-changed')).toBe(true);
    expect(b!.getAttribute('data-changed-label')).toBe('Changed by the assistant');
    expect(sent('focus')).toEqual([{ type: 'focus', top: 0 }]);
  });

  it('tells the parent how tall the page is, once per change', () => {
    let height = 640;
    vi.spyOn(document.body, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect);
    draw('<section data-block="a"></section>');
    draw('<section data-block="a"></section>');
    expect(sent('height')).toEqual([{ type: 'height', height: 640 }]);
    // Past what the parent lets the frame grow to, the page scrolls inside the frame.
    height = 40_000;
    draw('<section data-block="a"></section>');
    expect(sent('height').at(-1)).toEqual({ type: 'height', height: 40_000 });
    expect(document.documentElement.classList.contains('pt-scroll')).toBe(true);
  });

  it('says why it cannot draw a picture of a page that is not there', async () => {
    document.body.replaceChildren();
    send({ type: 'snapshot' });
    await vi.waitFor(() => expect(sent('snapshot')).toEqual([{ type: 'snapshot', error: 'Nothing is drawn yet.' }]));
  });
});

describe('templates', () => {
  const sales = source(
    { campaign: 'String', sales: 'Nullable(Int64)', share: 'Float64', currency: 'LowCardinality(String)', day: 'Date' },
    [
      ['Alpha', 1200, 45.5, 'EUR', '2026-11-05'],
      ['Beta', 300.25, 12, 'EUR', '2026-11-06'],
      ['Gamma', null, 0, 'COP', '2026-11-07'],
    ],
  );

  it('fills bindings with the first row, aggregates and formats, in the page locale', () => {
    draw(
      `<section data-block="a">
        <p id="first">{{sales.campaign}}</p>
        <p id="sum">{{sales.sales|sum|num}}</p>
        <p id="count">{{sales.sales|count}}</p>
        <p id="date">{{sales.day|date}}</p>
        <p id="money">{{sales.sales|money:EUR}}</p>
        <p id="empty">{{sales.missing}}</p>
        <p id="from">{{filters.period.from|date}} – {{filters.period.to}}</p>
      </section>`,
      { data: { sales }, filters: { period: { from: '2026-11-01', to: '2026-11-30', preset: 'this_month', previous_from: '', previous_to: '' } } },
    );
    const at = (id: string) => text(document.getElementById(id));
    expect(at('first')).toBe('Alpha');
    expect(at('sum')).toBe('1,500.25');
    expect(at('count')).toBe('2');
    expect(at('date')).toBe('Nov 5, 2026');
    expect(at('money')).toBe('€1,200.00');
    expect(at('empty')).toBe('–');
    expect(at('from')).toBe('Nov 1, 2026 – 2026-11-30');

    draw('<section data-block="a"><p>{{sales.sales|sum|num}}</p></section>', { data: { sales }, locale: 'de-DE' });
    expect(text(page())).toBe('1.500,25');
  });

  it('never reads what an object inherits, whatever the template names', () => {
    draw('<section data-block="a"><p>{{sales.constructor}}|{{sales.__proto__}}|{{filters.toString}}|{{toString.x}}</p></section>', { data: { sales } });
    expect(text(page())).toBe('–|–|–|–');
  });

  it('marks a total of a cut-off data source, and says why', () => {
    const cut = { ...sales, truncated: true };
    draw('<section data-block="a"><p>Total: {{sales.sales|sum|int}} from {{sales.campaign}}</p></section>', { data: { sales: cut } });
    const mark = page()!.querySelector('.pt-partial')!;
    expect(mark.textContent).toBe('1,500');
    expect(mark.getAttribute('title')).toBe('Computed from the first 3 rows only; the data source returned more.');
    // The first row's value is a value, not a total: not marked.
    expect(text(page())).toBe('Total: 1,500 from Alpha');
    expect(page()!.querySelectorAll('.pt-partial')).toHaveLength(1);
  });

  it('takes each row its own currency, and never adds up amounts in several', () => {
    draw(
      `<section data-block="a">
        <ul><li data-each="r in sales">{{r.sales|money:r.currency}}</li></ul>
        <p id="all">{{sales.sales|sum|money:sales.currency}}</p>
      </section>`,
      { data: { sales } },
    );
    expect(Array.from(page()!.querySelectorAll('li')).map(text)).toEqual(['€1,200.00', '€300.25', '–']);
    expect(text(document.getElementById('all'))).toBe('Mixed currencies');

    const euros = source({ sales: 'Int32', currency: 'String' }, [[10, 'EUR'], [5, 'EUR']]);
    draw('<section data-block="a"><p>{{sales.sales|sum|money:sales.currency}}</p><p>{{sales.sales|money}}</p></section>', { data: { sales: euros }, currency: 'COP' });
    expect(Array.from(page()!.querySelectorAll('p')).map(text)).toEqual(['€15.00', 'COP 10']);
  });

  it('repeats loops, with the row in scope, and leaves out rows a rule rejects', () => {
    draw(
      `<section data-block="a"><table><tbody>
        <tr data-each="r in sales" data-if="r.sales > 500"><td>{{r.campaign}}</td><td>{{r.sales|int}}</td></tr>
      </tbody></table></section>`,
      { data: { sales } },
    );
    expect(Array.from(page()!.querySelectorAll('td')).map(text)).toEqual(['Alpha', '1,200']);

    // A loop over a source that failed, or does not exist, draws nothing.
    draw('<section data-block="a"><p data-each="r in nope">{{r.x}}</p><p data-each="r in broken">x</p><p data-each="bad loop">y</p></section>', {
      data: { broken: { error: 'Query failed' } },
    });
    expect(page()!.querySelectorAll('p')).toHaveLength(0);
  });

  it('caps a long loop with a note that fits where the loop is', () => {
    const many = source({ n: 'Int32' }, Array.from({ length: 501 }, (_, i) => [i]));
    draw(
      `<section data-block="a">
        <table><tbody><tr data-each="r in many"><td>{{r.n}}</td></tr></tbody></table>
        <ul><li data-each="r in many">{{r.n}}</li></ul>
        <p><span data-each="r in many">{{r.n}}</span></p>
      </section>`,
      { data: { many } },
    );
    expect(page()!.querySelectorAll('tbody tr')).toHaveLength(501);
    const row = page()!.querySelector('tbody tr:last-child td')!;
    expect(row.className).toBe('pt-loop-more');
    expect(row.getAttribute('colspan')).toBe('1000');
    expect(row.textContent).toBe('Showing the first 500 of 501 rows.');
    expect(page()!.querySelector('li:last-child')!.className).toBe('pt-loop-more');
    expect(page()!.querySelector('p > span:last-child')!.className).toBe('pt-loop-more');

    const cut = source({ n: 'Int32' }, [[1], [2]], true);
    draw('<section data-block="a"><div data-each="r in cut">{{r.n}}</div></section>', { data: { cut } });
    expect(text(page()!.querySelector('.pt-loop-more'))).toBe('Showing the first 2 rows; the data source returned more.');
  });

  it('drops tags and attributes a page may not use', () => {
    draw(
      `<section data-block="a" onclick="alert(1)">
        <p onmouseover="steal()" title="{{sales.campaign}}">Text<script>alert(1)</script><img src="x" onerror="alert(1)"><iframe src="/"></iframe></p>
        <a href="https://example.com">link</a>
      </section>`,
      { data: { sales } },
    );
    const p = page()!.querySelector('p')!;
    expect(p.outerHTML).toBe('<p title="Alpha">Text</p>');
    expect(page()!.querySelector('[onclick]')).toBeNull();
    expect(page()!.querySelector('a')).toBeNull();
  });

  it('fills styles with plain numbers and short words only, and applies conditional styles', () => {
    draw(
      `<section data-block="a">
        <div data-each="r in sales" style="width: {{r.share}}%; color: {{r.campaign}}" data-when="r.share < 20" data-when-style="color: var(--bad)"></div>
        <div id="odd" style="background: {{sales.day}}; width: {{sales.nope}}px"></div>
      </section>`,
      { data: { sales }, locale: 'de-DE' },
    );
    const styles = Array.from(page()!.querySelectorAll('div[style]')).map((d) => d.getAttribute('style'));
    // 45.5 stays 45.5 in German, where it would be written 45,5.
    expect(styles[0]).toBe('width: 45.5%; color: Alpha');
    expect(styles[1]).toBe('width: 12%; color: Beta; color: var(--bad)');
    expect(styles[3]).toBe('background: 2026-11-05; width: 0px');

    const evil = source({ v: 'String' }, [['red; background: url(https://example.com/x)']]);
    draw('<section data-block="a"><div style="color: {{evil.v}}">x</div></section>', { data: { evil } });
    expect(page()!.querySelector('div')!.getAttribute('style')).toBe('color: 0');
  });

  it('makes figures with a detail list open it, with their inputs as plain text', () => {
    draw(
      `<section data-block="a">
        <span data-each="r in sales" data-drill="orders" data-drill-campaign="{{r.campaign}}" data-drill-sales="{{r.sales}}" data-drill-day="{{r.day|date}}" data-drill-title="Orders of {{r.campaign}}">{{r.sales|int}}</span>
      </section>`,
      { data: { sales } },
    );
    const [first, , third] = Array.from(page()!.querySelectorAll<HTMLElement>('.pt-drill'));
    expect(first!.getAttribute('role')).toBe('button');
    expect(first!.tabIndex).toBe(0);
    expect(first!.title).toBe('Show the rows behind this figure');
    expect(first!.hasAttribute('data-drill')).toBe(false);
    click(first);
    expect(sent('drill')).toEqual([{ type: 'drill', name: 'orders', inputs: { campaign: 'Alpha', sales: '1200', day: 'Nov 5, 2026' }, title: 'Orders of Alpha' }]);
    // An empty value is an empty input; Enter opens it too.
    key(third!, { key: 'Enter' });
    expect(sent('drill')[1]).toMatchObject({ inputs: { campaign: 'Gamma', sales: '' } });
  });
});

describe('components', () => {
  const totals = source(
    {
      a: 'Nullable(Int32)',
      b: 'LowCardinality(Nullable(String))',
      c: 'Decimal(18, 3)',
      d: 'DECIMAL(18,3)',
      e: 'DateTime64(3)',
      f: 'TIMESTAMP WITH TIME ZONE',
      g: 'Date32',
      h: 'JSON',
      i: 'VARCHAR',
      currency: 'String',
    },
    [
      [null, 'x', '1.5', '2', '2026-11-05 10:00:00', '2026-11-05T10:00:00Z', '2026-11-05', 7, 'text', 'EUR'],
      [3, 'y', '2', '3', null, null, null, 8, 'more', 'USD'],
    ],
  );

  it('give a component its attributes, read as text, numbers, switches and lists', () => {
    draw('<section data-block="a"><pt-probe data="totals" title="T {{totals.b}}" height="320" bad="12px" flag="" off="false" yes="true" cols=" a, b ,, c "></pt-probe></section>', {
      data: { totals },
    });
    const ctx = last();
    expect(ctx.el.classList.contains('pt-component')).toBe(true);
    expect(ctx.attr('title')).toBe('T x');
    expect(ctx.attr('missing')).toBeUndefined();
    expect(ctx.number('height', 280)).toBe(320);
    expect(ctx.number('bad', 280)).toBe(280);
    expect(ctx.number('missing', 280)).toBe(280);
    expect([ctx.bool('flag', false), ctx.bool('off', true), ctx.bool('yes', false), ctx.bool('missing', true)]).toEqual([true, false, true, true]);
    expect(ctx.list('cols')).toEqual(['a', 'b', 'c']);
    expect(ctx.list('missing')).toEqual([]);
    expect(ctx.locale).toBe('en-US');
  });

  it('give a component its data, and what each column holds whatever database it came from', () => {
    draw('<section data-block="a"><pt-probe data="totals" other="totals"></pt-probe><pt-probe></pt-probe></section>', { data: { totals } });
    const [ctx, bare] = contexts;
    const table = ctx!.data()!;
    expect(table.rows[0]).toMatchObject({ a: null, b: 'x', h: 7 });
    expect(table.truncated).toBe(false);
    expect(ctx!.data('other')).toBe(table);
    expect(bare!.data()).toBeUndefined();
    const kinds = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'nope'].map((c) => [c, ctx!.kind(c)]));
    expect(kinds).toEqual({ a: 'number', b: 'text', c: 'number', d: 'number', e: 'datetime', f: 'datetime', g: 'date', h: 'number', i: 'text', nope: 'text' });
    expect(ctx!.kind('a', 'other')).toBe('number');
    expect(bare!.kind('a')).toBe('text');
  });

  it('give a component the platform helpers: numbers, aggregates, conditions and formats', () => {
    draw('<section data-block="a"><pt-probe data="totals"></pt-probe></section>', { data: { totals } });
    const ctx = last();
    const rows = ctx.data()!.rows;
    expect([ctx.toNumber('12.5'), ctx.toNumber(''), ctx.toNumber(true), ctx.toNumber('x')]).toEqual([12.5, null, 1, null]);
    expect(ctx.aggregate([1, '2', null], 'sum')).toBe(3);
    expect(ctx.aggregate([1, 2], 'median')).toBe(1);
    expect(ctx.aggregate('not a list' as unknown as unknown[], 'sum')).toBeNull();
    expect(ctx.test('a == 3', rows[1]!)).toBe(true);
    expect(ctx.test('a == b', { a: 'x', b: 'x' })).toBe(true);
    expect(ctx.test('constructor == 1', {})).toBe(false);
    expect(ctx.test('not a condition', rows[1]!)).toBe(false);
    expect([ctx.isFormat('num'), ctx.isFormat('money:EUR'), ctx.isFormat('money:currency'), ctx.isFormat('money:XYZ'), ctx.isFormat('pct:EUR'), ctx.isFormat('')]).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(ctx.format(1234.567)).toBe('1,234.57');
    expect(ctx.format(1234.567, 'int')).toBe('1,235');
    expect(ctx.format(5, 'nonsense')).toBe('5');
    expect(ctx.format(5, 'money:currency', rows[0])).toBe('€5.00');
    expect(ctx.format(5, 'money:currency', rows)).toBe('Mixed currencies');
    expect(ctx.format(5, 'money', rows)).toBe('$5.00');
    expect(ctx.currencies('money:currency', rows)).toEqual(['EUR', 'USD']);
    expect(ctx.currencies('money:currency', [])).toEqual(['USD']);
    expect(ctx.currencies('num', rows)).toEqual([]);
    expect(ctx.resolveFormat('money:currency', rows.slice(0, 1))).toBe('money:EUR');
    expect(ctx.resolveFormat('money0', rows)).toBe('money0:USD');
    expect(ctx.resolveFormat('money:currency', rows)).toBeNull();
    expect(ctx.resolveFormat('pct', rows)).toBe('pct');
    expect(ctx.t('data.empty')).toBe('No data for this selection.');
    expect(ctx.t('plugin.own', { n: 2 }, 'Own text {n}')).toBe('Own text 2');
    expect(ctx.t('plugin.unknown')).toBe('plugin.unknown');
  });

  it('draw in the page language, with the theme colors and palette of the mode', () => {
    draw('<section data-block="a"><pt-probe></pt-probe></section>', { locale: 'es-CO', theme: 'dark' });
    const ctx = last();
    expect(ctx.t('data.empty')).toBe('No hay datos para esta selección.');
    expect(ctx.theme.mode).toBe('dark');
    expect(ctx.theme.series).toHaveLength(8);
    expect(ctx.theme.series[0]).toBe('#338ced');
  });

  it('show an error in place of a component that is missing, fails or whose data failed', () => {
    behave = () => {
      throw new Error('boom');
    };
    draw(
      `<section data-block="a"><pt-nothing id="missing"></pt-nothing><pt-probe id="fails"></pt-probe><pt-probe id="bad-data" data="broken"></pt-probe></section>`,
      { data: { broken: { error: 'The query timed out' } } },
    );
    expect(text(document.querySelector('#missing .pt-error'))).toBe('The component <pt-nothing> is not available.');
    expect(text(document.querySelector('#fails .pt-error'))).toBe('This component failed to draw: boom');
    expect(text(document.querySelector('#bad-data .pt-error'))).toBe('The query timed out');
    // The page is drawn all the same.
    expect(sent('rendered')).toHaveLength(1);

    draw('<section data-block="a"><pt-nothing></pt-nothing></section>', { locale: 'es' });
    expect(text(page()!.querySelector('.pt-error'))).toBe('El componente <pt-nothing> no está disponible.');
  });

  it('undo what each component left before the page is drawn again, even when one cleanup fails', () => {
    const undone: string[] = [];
    behave = (ctx) => () => {
      undone.push(ctx.attr('id')!);
      if (ctx.attr('id') === 'one') throw new Error('cleanup failed');
    };
    draw('<section data-block="a"><pt-probe id="one"></pt-probe><pt-probe id="two"></pt-probe></section>');
    expect(undone).toEqual([]);
    draw('<section data-block="a"></section>');
    expect(undone).toEqual(['one', 'two']);
  });

  it('let a component open a detail list and download its data', () => {
    draw('<section data-block="a"><pt-probe data="totals"></pt-probe></section>', { data: { totals } });
    last().drill('by_day', { day: '2026-11-05', count: 3, none: null, gone: undefined }, 'Orders');
    last().drill('plain');
    last().download('totals');
    expect(sent('drill')).toEqual([
      { type: 'drill', name: 'by_day', inputs: { day: '2026-11-05', count: '3' }, title: 'Orders' },
      { type: 'drill', name: 'plain', inputs: {} },
    ]);
    expect(sent('download')).toEqual([{ type: 'download', source: 'totals' }]);
  });

  it('refuse to register a component under a wrong name, without render, or twice', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = { render: vi.fn() };
    window.platform.defineComponent('Bad_Name', first);
    window.platform.defineComponent('pt-norender', {} as never);
    window.platform.defineComponent('pt-probe', first);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('"Bad_Name" is not a component name'),
      expect.stringContaining('<pt-norender> needs an object with a render(ctx) function'),
      expect.stringContaining('<pt-probe> is already defined; the first definition stays'),
    ]);
    draw('<section data-block="a"><pt-probe></pt-probe><pt-norender></pt-norender></section>');
    expect(first.render).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(1);
    expect(text(page()!.querySelector('pt-norender'))).toBe('The component <pt-norender> is not available.');
  });

  it('draws placeholders while the data is on its way, and no component', () => {
    draw(
      `<section data-block="a">
        <pt-kpi label="Sales"></pt-kpi>
        <pt-table title="By campaign"></pt-table>
        <pt-bar-chart orientation="horizontal" height="200"></pt-bar-chart>
        <pt-bar-chart></pt-bar-chart>
        <pt-line-chart height="nonsense"></pt-line-chart>
        <pt-probe></pt-probe>
      </section>`,
      { skeleton: true, highlight: ['a'] },
    );
    const main = page()!;
    expect(main.className).toBe('pt-page pt-skeleton');
    expect(main.getAttribute('aria-busy')).toBe('true');
    expect(contexts).toHaveLength(0);
    expect(main.querySelector('.pt-changed')).toBeNull();
    expect(text(main.querySelector('pt-kpi .kpi-label'))).toBe('Sales');
    expect(text(main.querySelector('pt-table .pt-component-title'))).toBe('By campaign');
    expect(main.querySelectorAll('pt-table .pt-skel-row')).toHaveLength(6);
    const [across, up] = Array.from(main.querySelectorAll('.pt-skel-bars'));
    expect(across!.className).toBe('pt-skel-bars is-across');
    expect(across!.getAttribute('style')).toBe('height: 200px');
    expect(up!.className).toBe('pt-skel-bars is-up');
    expect(main.querySelector('pt-line-chart .pt-skel-area')!.getAttribute('style')).toBe('height: 280px');
    expect(sent('rendered')).toHaveLength(1);
  });

  it('draws charts again in the light theme to print a dark page, and back afterwards', () => {
    behave = (ctx) => {
      ctx.el.innerHTML = `<svg data-mode="${ctx.theme.mode}"></svg>`;
    };
    draw('<section data-block="a"><pt-probe></pt-probe></section>', { theme: 'dark' });
    const modes = () => contexts.map((c) => c.theme.mode);
    window.dispatchEvent(new Event('beforeprint'));
    expect(document.documentElement.dataset['theme']).toBe('light');
    window.dispatchEvent(new Event('afterprint'));
    expect(modes()).toEqual(['dark', 'light', 'dark']);
    expect(document.documentElement.dataset['theme']).toBe('dark');

    // A light page prints as it is.
    draw('<section data-block="a"><pt-probe></pt-probe></section>', { theme: 'light' });
    window.dispatchEvent(new Event('beforeprint'));
    window.dispatchEvent(new Event('afterprint'));
    expect(modes()).toEqual(['dark', 'light', 'dark', 'light']);
  });
});

describe('selection mode', () => {
  const byCampaign = source({ campaign: 'String', sales: 'Int32' }, [
    ['Alpha', 10],
    ['Beta', 20],
  ]);
  const html = `<section data-block="Sales" data-pt-node="1">
    <h2 data-pt-node="2">Sales</h2>
    <table data-pt-node="3"><tbody><tr data-each="r in by_campaign" data-pt-node="4"><td data-pt-node="5">{{r.campaign}}</td><td data-pt-node="6" data-drill="orders">{{r.sales}}</td></tr></tbody></table>
    <pt-probe data="by_campaign" data-pt-node="7" class="wide"></pt-probe>
  </section>`;

  const selections = () => sent('select').map((m) => m['selection'] as Record<string, unknown>);

  it('tells the parent what was clicked: the element, its rows, its sources and the way up to its block', () => {
    draw(html, { data: { by_campaign: byCampaign } });
    send({ type: 'select-mode', on: true });
    expect(document.documentElement.classList.contains('pt-selecting')).toBe(true);
    click(page()!.querySelectorAll('td')[2]);
    expect(selections()).toEqual([
      {
        node: 5,
        block: 'Sales',
        tag: 'td',
        text: 'Beta',
        rows: [{ campaign: 'Beta', sales: 20 }],
        sources: ['by_campaign'],
        attributes: {},
        path: [
          { node: 1, tag: 'section', current: false },
          { node: 3, tag: 'table', current: false },
          { node: 4, tag: 'tr', current: false },
          { node: 5, tag: 'td', current: true },
        ],
      },
    ]);
    // Widening the selection to the table.
    send({ type: 'select-path', depth: 1 });
    expect(selections()[1]).toMatchObject({ node: 3, tag: 'table', text: 'Alpha10Beta20' });
    send({ type: 'select-path', depth: 9 });
    expect(selections()).toHaveLength(2);
  });

  it('selects a figure instead of opening its detail list, with the mouse or the keyboard', () => {
    draw(html, { data: { by_campaign: byCampaign } });
    send({ type: 'select-mode', on: true });
    const figure = page()!.querySelector('td.pt-drill')!;
    click(figure);
    key(figure, { key: 'Enter' });
    expect(sent('drill')).toEqual([]);
    expect(selections().map((s) => s['node'])).toEqual([6, 6]);
  });

  it('selects a data point a component marked, and lets the parent widen it to the component', () => {
    behave = (ctx) => {
      const row = ctx.data()!.rows[1]!;
      const cell = document.createElement('span');
      cell.textContent = 'Beta: 20';
      ctx.el.appendChild(cell);
      ctx.mark(cell, { label: 'Beta', column: 'sales', row });
    };
    draw(html, { data: { by_campaign: byCampaign } });
    send({ type: 'select-mode', on: true });
    click(page()!.querySelector('pt-probe span'));
    expect(selections()[0]).toEqual({
      node: 7,
      block: 'Sales',
      tag: 'pt-probe',
      text: 'Beta: 20',
      rows: [],
      sources: ['by_campaign'],
      attributes: { data: 'by_campaign', 'data-pt-node': '7', class: 'wide' },
      point: { label: 'Beta', column: 'sales', row: { campaign: 'Beta', sales: 20 } },
      path: [
        { node: 1, tag: 'section', current: false },
        { node: 7, tag: 'pt-probe', current: false },
        { node: 7, tag: 'point', current: true },
      ],
    });
    send({ type: 'select-path', depth: 1 });
    expect(selections()[1]).not.toHaveProperty('point');
    expect(selections()[1]!['path']).toContainEqual({ node: 7, tag: 'pt-probe', current: true });
    send({ type: 'select-path', depth: 2 });
    expect(selections()[2]).toHaveProperty('point');
  });

  it('selects the point under the pointer of a drawing without an element per point', () => {
    behave = (ctx) => {
      ctx.el.innerHTML = '<svg><text>axis</text></svg>';
      ctx.hover({ label: 'Mar', column: 'sales' });
    };
    draw(html, { data: { by_campaign: byCampaign } });
    send({ type: 'select-mode', on: true });
    click(page()!.querySelector('pt-probe svg'));
    // The axis labels say nothing about what was selected: the point's label stands for it.
    expect(selections()[0]).toMatchObject({ node: 7, text: 'Mar', point: { label: 'Mar', column: 'sales' } });
  });

  it('forgets a selection when the parent clears it or the page is drawn again, and leaves the mode with Escape', () => {
    draw(html, { data: { by_campaign: byCampaign } });
    send({ type: 'select-mode', on: true });
    click(page()!.querySelector('h2'));
    send({ type: 'select-clear' });
    expect(sent('select-cleared')).toHaveLength(0);
    send({ type: 'select-path', depth: 0 });
    expect(selections()).toHaveLength(1);

    click(page()!.querySelector('h2'));
    draw(html, { data: { by_campaign: byCampaign } });
    expect(sent('select-cleared')).toHaveLength(1);

    key(document, { key: 'Escape' });
    expect(sent('select-mode')).toEqual([{ type: 'select-mode', on: false }]);
    expect(document.documentElement.classList.contains('pt-selecting')).toBe(false);
    // Out of the mode, a click acts again.
    click(page()!.querySelector('td.pt-drill'));
    expect(sent('drill')).toHaveLength(1);
  });

  it('ignores clicks outside numbered elements', () => {
    draw('<section data-block="a"><p>No number</p></section>');
    send({ type: 'select-mode', on: true });
    click(page()!.querySelector('p'));
    expect(selections()).toEqual([]);
  });
});

describe('edit mode', () => {
  const html = `<section data-block="intro" data-pt-node="1">
      <h2 data-pt-node="2">Weekly sales</h2>
      <p data-pt-node="3">Total {{s.n}}</p>
      <p data-pt-node="4">Plain <b>bold</b></p>
    </section>
    <section data-block="chart" data-width="half" data-pt-node="5"><p data-pt-node="6" data-drill="x">Fixed</p></section>
    <section data-block="table" data-pt-node="7"></section>`;
  const s = source({ n: 'Int32' }, [[3]]);
  const edits = () => sent('edit');
  const blockNamed = (name: string) => page()!.querySelector<HTMLElement>(`[data-block="${name}"]`)!;

  it('lets a person type over a fixed text, and sends it with the version it was drawn on', () => {
    draw(html, { data: { s }, rev: 7 });
    send({ type: 'edit-mode', on: true });
    const title = page()!.querySelector<HTMLElement>('h2')!;
    // Only fixed text can be typed over: not text with data, nor text with other elements in it.
    expect(Array.from(page()!.querySelectorAll('.pt-edit-text')).map((e) => e.getAttribute('data-pt-node'))).toEqual(['2', '6']);
    click(title);
    expect(title.contentEditable).toBe('plaintext-only');
    expect(sent('edit-pick')).toEqual([{ type: 'edit-pick', block: 'intro' }]);
    title.textContent = '  Monthly   sales ';
    key(title, { key: 'Enter' });
    expect(edits()).toEqual([{ type: 'edit', edit: { op: 'text', node: 2, text: 'Monthly sales' }, rev: 7 }]);
    expect(title.contentEditable).toBe('false');
  });

  it('puts the text back on Escape, when it is unchanged or when it was emptied', () => {
    draw(html, { data: { s } });
    send({ type: 'edit-mode', on: true });
    const title = page()!.querySelector<HTMLElement>('h2')!;
    for (const [typed, done] of [
      ['Something else', 'Escape'],
      ['Weekly  sales', 'Enter'],
      ['   ', 'Enter'],
    ] as const) {
      click(title);
      title.textContent = typed;
      key(title, { key: done });
      expect(title.textContent).toBe('Weekly sales');
    }
    expect(edits()).toEqual([]);
  });

  it('waits for the person to finish typing before drawing a new version', () => {
    draw(html, { data: { s }, rev: 1 });
    send({ type: 'edit-mode', on: true });
    const title = page()!.querySelector<HTMLElement>('h2')!;
    click(title);
    title.textContent = 'Typed';
    draw(html.replace('Weekly sales', 'Changed elsewhere'), { data: { s }, rev: 2 });
    expect(title.isConnected).toBe(true);
    expect(sent('rendered')).toHaveLength(1);
    // Leaving the field saves what was typed, on the version it was typed over; then the new one is drawn.
    title.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(edits()).toEqual([{ type: 'edit', edit: { op: 'text', node: 2, text: 'Typed' }, rev: 1 }]);
    expect(text(page()!.querySelector('h2'))).toBe('Changed elsewhere');
    expect(sent('rendered')).toHaveLength(2);
  });

  it('arranges blocks with the toolbar: move, width, duplicate and remove', () => {
    draw(html, { data: { s }, rev: 3 });
    send({ type: 'edit-mode', on: true });
    const chart = blockNamed('chart');
    chart.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    const bar = document.querySelector('.pt-edit-bar')!;
    expect(bar.getAttribute('aria-label')).toBe('Block chart');
    const button = (label: string) => bar.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    click(button('Move up'));
    click(button('Move down'));
    click(button('Duplicate'));
    click(button('Remove'));
    const width = bar.querySelector('select')!;
    expect(width.value).toBe('half');
    width.value = 'third';
    width.dispatchEvent(new Event('change'));
    expect(edits().map((m) => m['edit'])).toEqual([
      { op: 'move', block: 'chart', target: 'intro', place: 'before' },
      { op: 'move', block: 'chart', target: 'table', place: 'after' },
      { op: 'duplicate', block: 'chart' },
      { op: 'remove', block: 'chart' },
      { op: 'width', block: 'chart', width: 'third' },
    ]);
    expect(edits().every((m) => m['rev'] === 3)).toBe(true);

    // The first block cannot go up, the last cannot go down.
    blockNamed('intro').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(document.querySelector('.pt-edit-bar button[aria-label="Move up"]')).toBeNull();
    blockNamed('table').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(document.querySelector('.pt-edit-bar button[aria-label="Move down"]')).toBeNull();
    // Away from the blocks, the bar goes.
    document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(document.querySelector('.pt-edit-bar')).toBeNull();
  });

  it('moves a block by dragging its handle, and leaves it where it was on Escape', () => {
    draw(html, { data: { s } });
    send({ type: 'edit-mode', on: true });
    const rects: Record<string, Partial<DOMRect>> = {
      intro: { left: 0, right: 1000, top: 0, bottom: 100, width: 1000, height: 100 },
      chart: { left: 0, right: 500, top: 100, bottom: 300, width: 500, height: 200 },
      table: { left: 0, right: 1000, top: 300, bottom: 400, width: 1000, height: 100 },
    };
    for (const [name, rect] of Object.entries(rects)) vi.spyOn(blockNamed(name), 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000);
    const drag = (to: { x: number; y: number }, end: () => void) => {
      blockNamed('table').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      const handle = document.querySelector('.pt-edit-handle')!;
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      expect(document.documentElement.classList.contains('pt-drag-active')).toBe(true);
      document.dispatchEvent(new MouseEvent('pointermove', { clientX: to.x, clientY: to.y }));
      end();
      expect(document.documentElement.classList.contains('pt-drag-active')).toBe(false);
    };
    // Over the top half of a full-width block: before it.
    drag({ x: 500, y: 20 }, () => document.dispatchEvent(new MouseEvent('pointerup')));
    // Over the right half of a narrow block: after it.
    drag({ x: 400, y: 150 }, () => document.dispatchEvent(new MouseEvent('pointerup')));
    // Escape, or the browser taking the pointer, moves nothing.
    drag({ x: 500, y: 20 }, () => key(document, { key: 'Escape' }));
    drag({ x: 500, y: 20 }, () => document.dispatchEvent(new MouseEvent('pointercancel')));
    // Dropped over nothing: nothing moves.
    drag({ x: 5000, y: 5000 }, () => document.dispatchEvent(new MouseEvent('pointerup')));
    expect(edits().map((m) => m['edit'])).toEqual([
      { op: 'move', block: 'table', target: 'intro', place: 'before' },
      { op: 'move', block: 'table', target: 'chart', place: 'after' },
    ]);
  });

  it('marks the block the parent picked and asks to scroll to it', () => {
    draw(html, { data: { s } });
    send({ type: 'edit-mode', on: true });
    send({ type: 'edit-pick', block: 'chart' });
    expect(blockNamed('chart').classList.contains('pt-picked')).toBe(true);
    expect(sent('focus')).toHaveLength(1);
    send({ type: 'edit-pick', block: 42 });
    expect(page()!.querySelector('.pt-picked')).toBeNull();
    // Out of edit mode no block shows as picked.
    send({ type: 'edit-pick', block: 'chart' });
    send({ type: 'edit-mode', on: false });
    expect(page()!.querySelector('.pt-picked')).toBeNull();
  });

  it('passes undo and redo keys to the parent, except inside fields, and never opens a detail list', () => {
    draw(html, { data: { s } });
    send({ type: 'edit-mode', on: true });
    key(document.body, { key: 'z', ctrlKey: true });
    key(document.body, { key: 'Z', ctrlKey: true, shiftKey: true });
    key(document.body, { key: 'y', metaKey: true });
    key(document.body, { key: 'z' });
    blockNamed('chart').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    key(document.querySelector('.pt-edit-bar select')!, { key: 'z', ctrlKey: true });
    expect(sent('edit-key')).toEqual([
      { type: 'edit-key', key: 'undo' },
      { type: 'edit-key', key: 'redo' },
      { type: 'edit-key', key: 'redo' },
    ]);
    const figure = page()!.querySelector('.pt-drill')!;
    key(figure, { key: 'Enter' });
    click(figure);
    expect(sent('drill')).toEqual([]);

    // Out of edit mode the keys are the page's own.
    send({ type: 'edit-mode', on: false });
    key(document.body, { key: 'z', ctrlKey: true });
    expect(sent('edit-key')).toHaveLength(3);
  });
});

describe('pictures of the page', () => {
  /** A canvas jsdom cannot draw: the calls are kept, and the picture is a fixed PNG. */
  function canvas(ok = true) {
    const calls: unknown[][] = [];
    const ctx = {
      fillStyle: '',
      fillRect: (...a: unknown[]) => calls.push(['fillRect', ...a]),
      scale: (...a: unknown[]) => calls.push(['scale', ...a]),
      drawImage: (_image: unknown, ...a: unknown[]) => calls.push(['drawImage', ...a]),
    };
    let svg = '';
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value(this: HTMLImageElement) {
        svg = decodeURIComponent(this.src.slice(this.src.indexOf(',') + 1));
        return Promise.resolve();
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue((ok ? ctx : null) as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,UE5H');
    return { calls, svg: () => svg };
  }

  afterEach(() => {
    delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
  });

  const size = (width: number, height: number) => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(width);
    vi.spyOn(document.body, 'getBoundingClientRect').mockReturnValue({ height } as DOMRect);
  };

  it('draws the page as a PNG at twice its size, with the styles written in', async () => {
    const { calls, svg } = canvas();
    size(800, 600);
    draw('<section data-block="a"><h2>Weekly sales</h2><p>Up <strong>12 %</strong></p></section>');
    send({ type: 'snapshot' });
    await vi.waitFor(() => expect(sent('snapshot')).toEqual([{ type: 'snapshot', url: 'data:image/png;base64,UE5H' }]));
    expect(svg()).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="800" height="600"><foreignObject/);
    expect(svg()).toContain('Weekly sales');
    expect(svg()).toMatch(/<h2 style="[^"]+">/);
    expect(calls).toContainEqual(['scale', 2, 2]);
    expect(calls).toContainEqual(['drawImage', 0, 0]);
    // The probes it measured the plain styles with are gone.
    expect(document.body.children).toHaveLength(1);
  });

  it('says why it cannot: too many parts, too long, or no canvas', async () => {
    canvas(false);
    size(800, 600);
    draw(`<section data-block="a">${'<i>x</i>'.repeat(20_000)}</section>`);
    send({ type: 'snapshot' });
    size(800, 40_000);
    draw('<section data-block="a"><p>Long</p></section>');
    send({ type: 'snapshot' });
    size(800, 600);
    send({ type: 'snapshot' });
    await vi.waitFor(() => expect(sent('snapshot')).toHaveLength(3));
    expect(sent('snapshot').map((m) => m['error'])).toEqual([
      'This page has too many parts (20,002) to save as an image. Save it as PDF, or download its data as CSV.',
      'This page is too long to save as an image. Save it as PDF.',
      'The browser cannot draw the image.',
    ]);
  });
});

describe('resizing', () => {
  /** A ResizeObserver the test reports sizes through, as a browser would after layout. */
  class Watched {
    static all: Watched[] = [];
    disconnected = false;
    constructor(readonly report: (entries: { contentRect: { width: number; height: number } }[]) => void) {
      Watched.all.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    size(width: number, height: number) {
      this.report([{ contentRect: { width, height } }]);
    }
  }

  it('calls a component back when its width changes, once per frame, and stops when it is drawn again', async () => {
    vi.stubGlobal('ResizeObserver', Watched);
    let calls = 0;
    behave = (ctx) => ctx.onResize(() => calls++);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 400, height: 0 } as DOMRect);
    draw('<section data-block="a"><pt-probe></pt-probe></section>');
    const observer = Watched.all.at(-1)!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    // The first report is the size it was drawn at; only its height grew as it added its notes.
    observer.size(400, 300);
    await frame();
    expect(calls).toBe(0);
    observer.size(400, 320);
    observer.size(600, 320);
    observer.size(500, 320);
    await frame();
    await frame();
    expect(calls).toBe(1);
    draw('<section data-block="a"></section>');
    expect(observer.disconnected).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe('selection boxes', () => {
  it('outline what the pointer is over while selecting, and hide when selecting ends', () => {
    draw('<section data-block="a" data-pt-node="1"><p data-pt-node="2">Text</p></section>');
    send({ type: 'select-mode', on: true });
    const numbered = page()!.querySelector('p');
    numbered!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    const hover = document.querySelector<HTMLElement>('.pt-select-hover')!;
    expect(hover.hidden).toBe(false);
    expect(hover.getAttribute('aria-hidden')).toBe('true');
    // Over nothing numbered: no outline.
    page()!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(hover.hidden).toBe(true);
    numbered!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    send({ type: 'select-mode', on: false });
    expect(hover.hidden).toBe(true);
  });
});
