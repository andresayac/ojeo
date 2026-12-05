import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentSpec } from '../../../web/src/api';
import { t } from '../../../web/src/i18n';
import { changedAttributes, ComponentControls, componentsIn, type ControlContext } from '../../../web/src/pages/dashboard/ComponentControls';
import { attributeLabel, valueLabel } from '../../../web/src/pages/dashboard/attributeLabels';

/** Setting a component by hand in the studio, with controls made from its manifest. */

const BAR: ComponentSpec = {
  tag: 'pt-bar-chart',
  title: 'Bar chart',
  description: 'Bars per category.',
  attributes: {
    data: { type: 'data', description: 'Data source.', required: true },
    x: { type: 'column', of: 'data', description: 'Category column.', required: true },
    y: { type: 'columns', of: 'data', description: 'Value columns.', required: true },
    orientation: { type: 'enum', values: ['vertical', 'horizontal'], default: 'vertical', description: 'Which way the bars go.' },
    stacked: { type: 'boolean', description: 'Stack the series.' },
    limit: { type: 'number', min: 1, max: 100, description: 'Bars at most.' },
    format: { type: 'format', description: 'Format of the values.' },
    drill: { type: 'drill', description: 'Detail list a bar opens.' },
  },
};

const PAGE = `<section data-block="Sales" data-pt-node="0"><h2 data-pt-node="1">Sales</h2>
  <pt-bar-chart data-pt-node="2" data="by" x="campaign" y="sales" orientation="horizontal" class="wide"></pt-bar-chart>
  <pt-mystery data-pt-node="3" data="by"></pt-mystery></section>
<section data-block="Other" data-pt-node="4"><pt-bar-chart data-pt-node="5" data="by" x="campaign" y="cost"></pt-bar-chart></section>`;

const context: ControlContext = {
  sources: ['by', 'totals'],
  drills: ['orders'],
  columnsOf: (source) => (source === 'by' ? ['campaign', 'sales', 'cost'] : null),
};

const show = (onEdit = vi.fn(), over: Partial<Parameters<typeof ComponentControls>[0]> = {}) => {
  render(<ComponentControls block="Sales" frameHtml={PAGE} specs={[BAR]} failed={false} context={context} busy={false} onEdit={onEdit} {...over} />);
  return onEdit;
};

describe('the components of a block', () => {
  it('finds the components of the block picked, with their numbers and attributes', () => {
    expect(componentsIn(PAGE, 'Sales')).toEqual([
      { node: 2, tag: 'pt-bar-chart', attributes: { data: 'by', x: 'campaign', y: 'sales', orientation: 'horizontal', class: 'wide' } },
      { node: 3, tag: 'pt-mystery', attributes: { data: 'by' } },
    ]);
    expect(componentsIn(PAGE, 'Other').map((c) => c.node)).toEqual([5]);
    expect(componentsIn(PAGE, 'Nope')).toEqual([]);
    expect(componentsIn('<section data-block="X"><img src="x" onerror="window.__ran = true"><pt-kpi data-pt-node="9"></pt-kpi></section>', 'X')).toHaveLength(1);
    expect((window as unknown as { __ran?: boolean }).__ran).toBeUndefined();
  });

  it('sends only what changed, and null for an attribute taken out', () => {
    expect(changedAttributes({ data: 'by', x: 'campaign' }, { data: 'by', x: 'sales', stacked: null, limit: '5' })).toEqual({ x: 'sales', limit: '5' });
    expect(changedAttributes({ orientation: 'horizontal' }, { orientation: null })).toEqual({ orientation: null });
  });

  it('names attributes and values in the interface language, and makes unknown ones readable', () => {
    expect(attributeLabel('max-rows')).toBe(t('attr.max-rows'));
    expect(attributeLabel('glow-size')).toBe('Glow size');
    expect(attributeLabel('constructor')).toBe('Constructor');
    expect(valueLabel('desc', 'sort')).toBe(t('attr.value.desc'));
    expect(valueLabel('sideways', 'orientation')).toBe('sideways');
  });
});

describe('ComponentControls', () => {
  it('shows each attribute with the control its type asks for, filled with what the component has', async () => {
    show();
    const form = screen.getByRole('group', { name: t('ctrl.title', { component: t('sel.kind.barChart') }) });
    const data = within(form).getByRole('combobox', { name: attributeLabel('data') }) as HTMLSelectElement;
    expect(data.value).toBe('by');
    expect(Array.from(data.options).map((o) => o.value)).toEqual(['by', 'totals']);
    const x = within(form).getByRole('combobox', { name: attributeLabel('x') }) as HTMLSelectElement;
    expect(Array.from(x.options).map((o) => o.value)).toEqual(['campaign', 'sales', 'cost']);
    expect((within(form).getByRole('checkbox', { name: 'sales' }) as HTMLInputElement).checked).toBe(true);
    expect((within(form).getByRole('checkbox', { name: 'cost' }) as HTMLInputElement).checked).toBe(false);
    const orientation = within(form).getByRole('combobox', { name: attributeLabel('orientation') }) as HTMLSelectElement;
    expect(orientation.value).toBe('horizontal');
    expect(orientation.options[0]!.textContent).toBe(t('ctrl.defaultIs', { value: valueLabel('vertical', 'orientation') }));
    // What it does not use yet waits under "More settings".
    const more = within(form).getByText(t('ctrl.more')).closest('details')!;
    expect(within(more).getByRole('checkbox', { name: attributeLabel('stacked') })).toBeTruthy();
    expect(within(more).getByRole('spinbutton', { name: attributeLabel('limit') })).toBeTruthy();
    expect(within(more).getByRole('combobox', { name: attributeLabel('drill') })).toBeTruthy();
    // A component whose plugin the team has not enabled has no controls, and says why.
    expect(screen.getByText(t('ctrl.unknown'))).toBeTruthy();
    expect(screen.getByRole('button', { name: t('ctrl.apply') })).toHaveProperty('disabled', true);
  });

  it('applies the changes as one edit of that component', async () => {
    const onEdit = show();
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('checkbox', { name: 'cost' }));
    await user.selectOptions(screen.getByRole('combobox', { name: attributeLabel('orientation') }), '');
    await user.click(screen.getByText(t('ctrl.more')));
    await user.click(screen.getByRole('checkbox', { name: attributeLabel('stacked') }));
    await user.type(screen.getByRole('spinbutton', { name: attributeLabel('limit') }), '8');
    await user.selectOptions(screen.getByRole('combobox', { name: attributeLabel('format') }), 'ratio');
    expect(screen.getByText(t('ctrl.changes', { n: 5 }))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('ctrl.apply') }));
    expect(onEdit).toHaveBeenCalledWith({
      op: 'attrs',
      node: 2,
      attrs: { y: 'sales,cost', orientation: null, stacked: 'true', limit: '8', format: 'ratio' },
    });
  });

  it('discards what was changed, and keeps a value no longer among the choices as written', async () => {
    render(
      <ComponentControls
        block="Sales"
        frameHtml={PAGE.replace('x="campaign"', 'x="region"')}
        specs={[BAR]}
        failed={false}
        context={context}
        busy={false}
        onEdit={vi.fn()}
      />,
    );
    const user = userEvent.setup({ delay: null });
    const x = screen.getByRole('combobox', { name: attributeLabel('x') }) as HTMLSelectElement;
    expect(x.value).toBe('region');
    expect(x.options[x.selectedIndex]!.textContent).toBe(t('ctrl.custom', { value: 'region' }));
    await user.selectOptions(x, 'sales');
    expect(screen.getByText(t('ctrl.change'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('ctrl.discard') }));
    expect((screen.getByRole('combobox', { name: attributeLabel('x') }) as HTMLSelectElement).value).toBe('region');
    expect(screen.queryByText(t('ctrl.change'))).toBeNull();
  });

  it('writes columns by hand while the data has not loaded, and waits for the manifests', () => {
    const { unmount } = render(
      <ComponentControls block="Sales" frameHtml={PAGE} specs={[BAR]} failed={false} context={{ ...context, columnsOf: () => null }} busy={false} onEdit={vi.fn()} />,
    );
    expect((screen.getByRole('textbox', { name: attributeLabel('x') }) as HTMLInputElement).value).toBe('campaign');
    expect((screen.getByRole('textbox', { name: attributeLabel('y') }) as HTMLInputElement).value).toBe('sales');
    unmount();
    render(<ComponentControls block="Sales" frameHtml={PAGE} specs={null} failed={false} context={context} busy={false} onEdit={vi.fn()} />);
    expect(screen.getByText(t('ctrl.loading'))).toBeTruthy();
  });
});
