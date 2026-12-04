import { describe, expect, it } from 'vitest';
import { nodeInfo, numberNodes } from '../src/dashboards/nodes.js';

/** Numbering the elements of a page so a selection in the drawn dashboard names one. */

const PAGE = `<section data-block="Summary" data-width="full">
  <h2 class="title">Sales</h2>
  <pt-kpi label="Sales" data="sales" value="sales"></pt-kpi>
</section>
<section data-block="Detail">
  <table class="table">
    <tr data-each="r in sales"><td>{{r.campaign}}</td><td class="num">{{r.sales|num}}</td></tr>
  </table>
  <BR>
</section>`;

describe('element numbers', () => {
  it('numbers every start tag in document order and changes nothing else', () => {
    const numbered = numberNodes(PAGE);
    expect(numbered).toContain('<section data-pt-node="0" data-block="Summary"');
    expect(numbered).toContain('<h2 data-pt-node="1" class="title">');
    expect(numbered).toContain('<pt-kpi data-pt-node="2" label="Sales"');
    expect(numbered).toContain('<td data-pt-node="7" class="num">');
    expect(numbered).toContain('<BR data-pt-node="8">');
    expect(numbered.replace(/ data-pt-node="\d+"/g, '')).toBe(PAGE);
  });

  it('finds an element: its block, its exact html and the loops around it', () => {
    expect(nodeInfo(PAGE, 7)).toEqual({
      node: 7,
      tag: 'td',
      block: 'Detail',
      source: '<td class="num">{{r.sales|num}}</td>',
      loops: [{ variable: 'r', source: 'sales' }],
      attributes: {},
    });
    expect(nodeInfo(PAGE, 2)).toMatchObject({ tag: 'pt-kpi', block: 'Summary', loops: [], attributes: { data: 'sales', value: 'sales' } });
    expect(nodeInfo(PAGE, 0)?.source).toBe(PAGE.slice(0, PAGE.indexOf('</section>') + '</section>'.length));
  });

  it('knows nothing of numbers that are not elements of a block', () => {
    expect(nodeInfo(PAGE, 99)).toBeNull();
    expect(nodeInfo(PAGE, -1)).toBeNull();
    expect(nodeInfo(PAGE, 1.5)).toBeNull();
    expect(nodeInfo('<p>outside</p>', 0)).toBeNull();
  });
});
