import { beforeEach, describe, expect, it } from 'vitest';
import '../../../web/frame/runtime';
import '../../../plugins/funnel/index.js';
import { draw, listen, page, source, text } from './harness';

/** The example plugin pt-funnel, drawn by the frame's runtime as a dashboard would be. */

beforeEach(listen);

function funnel(attrs: string, data: ReturnType<typeof source>, more: Record<string, unknown> = {}) {
  draw(`<section data-block="b"><pt-funnel data="f" stage="stage" value="n" ${attrs}></pt-funnel></section>`, { data: { f: data }, ...more });
  return page()!.querySelector<HTMLElement>('pt-funnel')!;
}

const stages = source({ stage: 'String', n: 'Int32' }, [
  ['Leads', 1000],
  ['Contacted', 400],
  [null, 0],
  ['Sold', 50],
]);

describe('pt-funnel', () => {
  it('draws each stage with its volume, a bar to scale and the rates between stages', () => {
    const el = funnel('title="Lead funnel" format="int"', stages);
    expect(text(el.querySelector('.pt-component-title'))).toBe('Lead funnel');
    expect(el.querySelector('.pt-funnel')!.getAttribute('role')).toBe('list');
    const rows = Array.from(el.querySelectorAll('.pt-funnel-row'));
    expect(rows.map((r) => [text(r.querySelector('.pt-funnel-stage')), text(r.querySelector('.pt-funnel-value'))])).toEqual([
      ['Leads', '1,000'],
      ['Contacted', '400'],
      ['–', '0'],
      ['Sold', '50'],
    ]);
    // A bar never vanishes, even for nothing.
    expect(rows.map((r) => r.querySelector<HTMLElement>('.pt-funnel-bar')!.style.width)).toEqual(['100%', '40%', '0.5%', '5%']);
    // After a stage with nothing in it, its rate is not a number.
    expect(Array.from(el.querySelectorAll('.pt-funnel-rate')).map(text)).toEqual([
      '↓ 40.0% of previous · 40.0% of first',
      '↓ 0.0% of previous · 0.0% of first',
      '↓ – of previous · 5.0% of first',
    ]);
  });

  it('speaks the page language, and leaves out the rates when asked', () => {
    const es = funnel('', stages, { locale: 'es-ES' });
    expect(text(es.querySelector('.pt-funnel-rate'))).toMatch(/^↓ 40,0\s?% de la anterior · 40,0\s?% de la primera$/);
    const plain = funnel('rates="false"', stages);
    expect(plain.querySelector('.pt-funnel-rate')).toBeNull();
  });

  it('reads stages that are dates as dates, and amounts in their row currency', () => {
    const el = funnel('format="money:currency"', source({ stage: 'Date', n: 'Float64', currency: 'String' }, [['2026-11-01', 10, 'EUR']]));
    expect(text(el.querySelector('.pt-funnel-stage'))).toBe('Nov 1, 2026');
    expect(text(el.querySelector('.pt-funnel-value'))).toBe('€10.00');
  });

  it('adds its style sheet once, however many funnels the page has', () => {
    draw('<section data-block="b"><pt-funnel data="f" stage="stage" value="n"></pt-funnel><pt-funnel data="f" stage="stage" value="n"></pt-funnel></section>', {
      data: { f: stages },
    });
    expect(document.querySelectorAll('#pt-funnel-style')).toHaveLength(1);
  });

  it('says when it has no stages, and that later stages may be missing when the data was cut off', () => {
    expect(text(funnel('', source({ stage: 'String', n: 'Int32' }, [])).querySelector('.pt-empty'))).toBe('No data for this selection.');
    const cut = funnel('', { ...stages, truncated: true });
    expect(text(cut.querySelector('.pt-truncated'))).toBe('Showing the first 4 rows; the data source returned more.');
  });
});
