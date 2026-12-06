import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Dashboard, FrameSelection, TeamAdmin, TeamDataset } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { Datasets } from '../../web/src/pages/AdminDatasets';
import { SelectionCard } from '../../web/src/pages/SelectionCard';
import { fakeServer } from './fake-server';

/** Datasets built on others: what each is built on and what is built on it, for leads and for whoever reads a figure. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const dataset = (over: Partial<TeamDataset>): TeamDataset => ({
  name: 'x',
  description: '',
  connection: 'replica',
  reads_apps: false,
  parameters: 0,
  columns: 2,
  used_by: [],
  updated_at: new Date().toISOString(),
  updated_by: 'Ana',
  certified: false,
  certified_at: null,
  certified_by: null,
  cache_seconds: null,
  based_on: [],
  base_of: [],
  ...over,
});

describe('the team’s datasets', () => {
  it('say what each is built on and what is built on it, and a base cannot be deleted or renamed', () => {
    const data = {
      datasets: [
        dataset({ name: 'valid_orders', base_of: ['orders_by_campaign'] }),
        dataset({ name: 'orders_by_campaign', based_on: ['valid_orders'] }),
      ],
    } as unknown as TeamAdmin;
    render(<Datasets team="demo/spain" data={data} reload={async () => undefined} />);
    const [base, built] = screen.getAllByRole('listitem');
    expect(within(base!).getByText(t('team.datasets.baseOf', { names: 'orders_by_campaign' }))).toBeTruthy();
    expect(within(base!).queryByRole('button', { name: t('team.datasets.delete') })).toBeNull();
    expect(within(base!).queryByRole('button', { name: t('team.datasets.rename') })).toBeNull();
    expect(within(built!).getByText(t('team.datasets.basedOn', { names: 'valid_orders' }))).toBeTruthy();
    expect(within(built!).getByRole('button', { name: t('team.datasets.delete') })).toBeTruthy();
  });
});

describe('where an element’s data comes from', () => {
  it('names the datasets its query is built on, and which a lead certified', async () => {
    fakeServer({
      'GET /api/dashboards/sales/sources/sales': () => ({
        source: 'sales',
        label: 'Sales',
        dataset: 'orders_by_campaign',
        params: {},
        description: null,
        certified: false,
        certified_by: null,
        columns: [],
        sql: 'SELECT o.campaign, count() AS sales FROM {{dataset:valid_orders}} AS o GROUP BY o.campaign',
        cache_seconds: null,
        based_on: [
          { name: 'valid_orders', certified: true },
          { name: 'campaigns', certified: false },
        ],
      }),
    });
    const selection: FrameSelection = { node: 1, block: 'sales', tag: 'p', text: '12', rows: [], sources: ['sales'], attributes: {}, path: [] };
    const board = { name: 'sales', locale: 'en-US', doc: { data: { sales: { dataset: 'orders_by_campaign' } } }, version: { kind: 'draft', number: 1 } } as unknown as Dashboard;
    render(
      <SelectionCard selection={selection} dashboard={board} data={null} canAsk={false} onAsk={() => undefined} onClear={() => undefined} onPath={() => undefined} onSelectAnother={() => undefined} />,
    );
    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: t('sel.showQuery') }));
    const line = (await screen.findByText(t('sel.basedOn'), { exact: false })).closest('p')!;
    expect(line.textContent).toBe(`${t('sel.basedOn')} valid_orders ${t('team.datasets.certified')}, campaigns`);
  });
});
