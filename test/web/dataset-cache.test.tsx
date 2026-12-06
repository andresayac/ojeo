import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Dashboard, FrameSelection, SourceInfo, TeamAdmin, TeamDataset } from '../../web/src/api';
import { keptFor, t } from '../../web/src/i18n';
import { Datasets } from '../../web/src/pages/AdminDatasets';
import { SelectionCard } from '../../web/src/pages/SelectionCard';
import { fakeServer } from './fake-server';

/** How long a dataset's results are kept: chosen by a team lead, and said where a dashboard's data comes from. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const dataset = (over: Partial<TeamDataset> = {}): TeamDataset => ({
  name: 'sales_by_campaign',
  description: 'Sales per campaign.',
  connection: 'replica',
  reads_apps: false,
  parameters: 1,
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

describe('keptFor', () => {
  it('says each choice in words', () => {
    expect([null, 0, 60, 900, 3600, 21600, 86400].map(keptFor)).toEqual([
      t('team.datasets.keep.default'),
      t('team.datasets.keep.none'),
      '1 minute',
      '15 minutes',
      '1 hour',
      '6 hours',
      '1 day',
    ]);
  });
});

describe('a dataset’s results, in the team’s datasets', () => {
  it('are kept for what a lead chooses, and back to the default', async () => {
    let current = dataset();
    const server = fakeServer({
      'PUT /api/admin/teams/demo/spain/datasets/sales_by_campaign/cache': (req) => {
        const seconds = (req.body as { seconds: number | null }).seconds;
        current = dataset({ cache_seconds: seconds });
        return { seconds };
      },
    });
    const data = () => ({ datasets: [current] }) as unknown as TeamAdmin;
    const view = render(<Datasets team="demo/spain" data={data()} reload={async () => view.rerender(<Datasets team="demo/spain" data={data()} reload={async () => undefined} />)} />);
    const user = userEvent.setup({ delay: null });
    const select = screen.getByRole('combobox', { name: t('team.datasets.keepOf', { name: 'sales_by_campaign' }) }) as HTMLSelectElement;
    expect(select.value).toBe('');
    // The default is offered once, not again as a choice of its own.
    expect([...select.options].map((o) => o.text)).toEqual([t('team.datasets.keep.default'), t('team.datasets.keep.none'), t('team.datasets.keep.seconds', { n: 10 }), t('team.datasets.keep.seconds', { n: 30 }), '1 minute', '15 minutes', '1 hour', '6 hours', '1 day']);
    await user.selectOptions(select, '3600');
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('3600'));
    expect(server.to('PUT /api/admin/teams/demo/spain/datasets/sales_by_campaign/cache')[0]!.body).toEqual({ seconds: 3600 });
  });

  it('show five minutes chosen outright as a choice of its own', () => {
    render(<Datasets team="demo/spain" data={{ datasets: [dataset({ cache_seconds: 300 })] } as unknown as TeamAdmin} reload={async () => undefined} />);
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(select.value).toBe('300');
    expect(select.selectedOptions[0]!.text).toBe('5 minutes');
  });
});

describe('where an element’s data comes from', () => {
  const selection: FrameSelection = { node: 1, block: 'sales', tag: 'p', text: '12', rows: [], sources: ['sales'], attributes: {}, path: [] };
  const board = { name: 'sales', locale: 'en-US', doc: { data: { sales: { dataset: 'sales_by_campaign', label: 'Sales' } } }, version: { kind: 'draft', number: 1 } } as unknown as Dashboard;
  const info = (cache_seconds: number | null): SourceInfo => ({
    source: 'sales',
    label: 'Sales',
    dataset: 'sales_by_campaign',
    params: {},
    description: null,
    certified: false,
    certified_by: null,
    columns: [],
    sql: 'SELECT 1',
    cache_seconds,
    based_on: [],
  });
  const card = () => (
    <SelectionCard selection={selection} dashboard={board} data={null} canAsk={false} onAsk={() => undefined} onClear={() => undefined} onPath={() => undefined} onSelectAnother={() => undefined} />
  );

  it('says how long its results are kept, which is why a number may not have moved yet', async () => {
    fakeServer({ 'GET /api/dashboards/sales/sources/sales': () => info(3600) });
    render(card());
    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: t('sel.showQuery') }));
    await screen.findByText(t('sel.kept', { time: '1 hour' }));
  });

  it('says the default when a lead chose nothing, and when nothing is kept', async () => {
    fakeServer({ 'GET /api/dashboards/sales/sources/sales': () => info(null) });
    const view = render(card());
    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: t('sel.showQuery') }));
    await screen.findByText(t('sel.kept', { time: '5 minutes' }));
    view.unmount();
    fakeServer({ 'GET /api/dashboards/sales/sources/sales': () => info(0) });
    render(card());
    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: t('sel.showQuery') }));
    await screen.findByText(t('sel.live'));
  });
});
