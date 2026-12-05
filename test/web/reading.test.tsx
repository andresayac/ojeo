import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { t } from '../../web/src/i18n';
import { conditionWords, readingOf, ReadingPanel, ruleSentence, styleWords } from '../../web/src/pages/dashboard/ReadingPanel';

/** "How to read it": what each block measures and the rules the page follows, in words; editors switch rules and describe blocks. */

// The page as the frame gets it: every element numbered.
const FRAME = `
<section data-pt-node="0" data-block="Summary" data-tab="main" data-description="Sales in the period.">
  <h2 data-pt-node="1" class="title">Sales</h2>
  <p data-pt-node="2" data-if="sales.sales > 0" class="bad">Below plan</p>
</section>
<section data-pt-node="3" data-block="Detail" data-tab="main">
  <table data-pt-node="4" class="table">
    <tr data-pt-node="5" data-each="r in sales"><td data-pt-node="6">{{r.campaign}}</td>
      <td data-pt-node="7" class="num" data-when="r.sales >= 30" data-when-style="color: var(--good); font-weight: 600">{{r.sales|num}}</td>
      <td data-pt-node="8" data-when-off="r.share < 0.1" data-when-style="background: var(--bad-soft)">{{r.share|pct}}</td></tr>
  </table>
</section>
<section data-pt-node="9" data-block="Notes" data-tab="main"><p data-pt-node="10">Plain text.</p></section>`;

describe('reading a page', () => {
  it('lists each block with its description and its rules, switched on or off', () => {
    const blocks = readingOf(FRAME);
    expect(blocks.map((b) => [b.name, b.label, b.description, b.rules.map((r) => [r.node, r.rule, r.on, r.what])])).toEqual([
      ['Summary', 'Sales', 'Sales in the period.', [[2, 'if', true, 'Below plan']]],
      [
        'Detail',
        'Detail',
        null,
        [
          [7, 'when', true, 'sales'],
          [8, 'when', false, 'share'],
        ],
      ],
      ['Notes', 'Notes', null, []],
    ]);
  });

  it('says rules in words', () => {
    expect(conditionWords('r.sales >= 30')).toBe('sales ≥ 30');
    expect(conditionWords("r.status != 'won'")).toBe("status ≠ 'won'");
    expect(conditionWords('r.cost > r.budget')).toBe('cost > budget');
    expect(styleWords('color: var(--good); font-weight: 600')).toBe(`${t('read.style.color.good')}, ${t('read.style.bold')}`);
    expect(styleWords('background: var(--bad-soft)')).toBe(t('read.style.bg.bad'));
    expect(styleWords('border: 1px solid red')).toBe(t('read.style.other', { css: 'border: 1px solid red' }));
    const [, detail] = readingOf(FRAME);
    expect(ruleSentence(detail!.rules[0]!)).toBe(t('read.rule.when', { what: 'sales', style: `${t('read.style.color.good')}, ${t('read.style.bold')}`, cond: 'sales ≥ 30' }));
  });
});

describe('ReadingPanel', () => {
  it('shows people who cannot change the page what applies, without switches', () => {
    render(<ReadingPanel description="Weekly sales." frameHtml={FRAME} tabs={[]} canEdit={false} onDraftElsewhere={false} busy={false} onEdit={() => undefined} />);
    expect(screen.getByText('Weekly sales.')).toBeTruthy();
    expect(screen.getByText('Sales in the period.')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // The rule switched off and the block with nothing to read are left out.
    expect(screen.queryByText(/share/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Notes' })).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('says when there is nothing to read', () => {
    render(<ReadingPanel description={undefined} frameHtml={'<section data-pt-node="0" data-block="A"><p data-pt-node="1">x</p></section>'} tabs={[]} canEdit={false} onDraftElsewhere={false} busy={false} onEdit={() => undefined} />);
    expect(screen.getByText(t('read.empty'))).toBeTruthy();
  });

  it('lets an editor of the draft switch rules and describe a block', async () => {
    const onEdit = vi.fn();
    render(<ReadingPanel description={undefined} frameHtml={FRAME} tabs={[]} canEdit onDraftElsewhere={false} busy={false} onEdit={onEdit} />);
    const user = userEvent.setup({ delay: null });
    const detail = screen.getByRole('region', { name: 'Detail' });
    const [green, share] = within(detail).getAllByRole('checkbox') as HTMLInputElement[];
    expect([green!.checked, share!.checked]).toEqual([true, false]);
    await user.click(green!);
    expect(onEdit).toHaveBeenLastCalledWith({ op: 'rule', node: 7, rule: 'when', on: false });
    await user.click(share!);
    expect(onEdit).toHaveBeenLastCalledWith({ op: 'rule', node: 8, rule: 'when', on: true });

    await user.click(within(detail).getByRole('button', { name: t('read.describe') }));
    await user.type(within(detail).getByRole('textbox', { name: t('read.description') }), '  Sales and share per campaign. ');
    await user.click(within(detail).getByRole('button', { name: t('common.save') }));
    expect(onEdit).toHaveBeenLastCalledWith({ op: 'describe', block: 'Detail', text: '  Sales and share per campaign. ' });
    expect(within(detail).queryByRole('textbox')).toBeNull();
  });
});
