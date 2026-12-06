import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DatasetExtract } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { Extracts } from '../../web/src/pages/AdminExtracts';
import { fakeServer } from './fake-server';

/** Scheduled extracts in the team's datasets: how each went, and setting a new one that runs at once. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const BASE = '/api/admin/teams/demo/spain/extracts';
const extract = (more: Partial<DatasetExtract> = {}): DatasetExtract => ({
  id: 'e1',
  dataset: 'queues_now',
  table: 'queues_history',
  mode: 'append',
  every_minutes: 15,
  keep_days: 30,
  created_by: 'Ana',
  next_run_at: new Date(Date.now() + 600_000).toISOString(),
  last_run_at: new Date().toISOString(),
  last_status: 'ok',
  last_error: null,
  last_rows: 12,
  paused: false,
  ...more,
});

describe('scheduled extracts', () => {
  it('say how each one goes, and run, pause and go on request', async () => {
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({
        extracts: [extract(), extract({ id: 'e2', dataset: 'sales', table: 'sales_copy', mode: 'replace', keep_days: null, every_minutes: 1440, last_status: 'failed', last_error: 'The replica did not answer.' })],
      }),
      [`POST ${BASE}/e1/run`]: () => ({ extract: extract() }),
      [`PATCH ${BASE}/e2`]: () => ({ extract: extract({ id: 'e2', paused: true }) }),
    });
    render(<Extracts team="demo/spain" datasets={['queues_now', 'sales']} />);
    const table = await screen.findByRole('table', { name: t('ext.title') });
    const [, first, second] = within(table).getAllByRole('row');
    expect(within(first!).getByText(new RegExp(t('ext.rows.other', { n: '12' })))).toBeTruthy();
    expect(within(first!).getByText(new RegExp(t('ext.every.minutes', { n: 15 })))).toBeTruthy();
    expect(within(second!).getByText('The replica did not answer.')).toBeTruthy();
    expect(within(second!).getByText(t('ext.failed'))).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    await user.click(within(first!).getByRole('button', { name: new RegExp(`${t('ext.run')}\\s*queues_history`) }));
    await waitFor(() => expect(server.to(`POST ${BASE}/e1/run`)).toHaveLength(1));
    await user.click(within(second!).getByRole('button', { name: new RegExp(`${t('ext.pause')}\\s*sales_copy`) }));
    await waitFor(() => expect(server.to(`PATCH ${BASE}/e2`)[0]?.body).toEqual({ paused: true }));
  });

  it('sets a new one, as a history kept some days, and runs it at once', async () => {
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({ extracts: [] }),
      [`POST ${BASE}`]: () => ({ extract: extract({ id: 'new', last_status: null }) }),
      [`POST ${BASE}/new/run`]: () => ({ extract: extract({ id: 'new' }) }),
    });
    render(<Extracts team="demo/spain" datasets={['queues_now', 'sales']} />);
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('ext.new') }));
    expect((screen.getByLabelText(t('ext.table')) as HTMLInputElement).value).toBe('queues_now_history');
    await user.selectOptions(screen.getByLabelText(t('ext.keep')), '90');
    await user.click(screen.getByRole('button', { name: t('ext.create') }));
    await waitFor(() => expect(server.to(`POST ${BASE}/new/run`)).toHaveLength(1));
    expect(server.to(`POST ${BASE}`)[0]?.body).toEqual({ dataset: 'queues_now', table: 'queues_now_history', mode: 'append', every_minutes: 15, keep_days: 90 });
    // A copy keeps no days.
    await user.click(screen.getByRole('button', { name: t('ext.new') }));
    await user.click(screen.getByRole('radio', { name: new RegExp(t('ext.mode.replace')) }));
    expect(screen.queryByLabelText(t('ext.keep'))).toBeNull();
  });
});
