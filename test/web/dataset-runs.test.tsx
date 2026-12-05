import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { t } from '../../web/src/i18n';
import { RunHistory } from '../../web/src/pages/AdminDatasets';

/** A dataset's history of runs, in its review: how the last day went and its latest runs. */

describe('RunHistory', () => {
  it('sums up the last day and lists the latest runs, a failed one with its error', () => {
    render(
      <RunHistory
        runs={{
          day: { runs: 12, failed: 1, median_ms: 340 },
          runs: [
            { at: new Date().toISOString(), by: 'Ana', source: 'dashboard', duration_ms: 320, rows: 7, error: null },
            { at: new Date().toISOString(), by: null, source: 'run_dataset', duration_ms: 1200, rows: null, error: 'Timeout' },
          ],
        }}
      />,
    );
    const history = screen.getByRole('region', { name: t('team.datasets.runs.title') });
    expect(within(history).getByText(/12/)).toBeTruthy();
    const rows = within(history).getAllByRole('row').slice(1);
    expect(rows.map((r) => Array.from(r.querySelectorAll('td')).slice(1).map((c) => c.textContent))).toEqual([
      ['Ana', t('team.datasets.runs.fromDashboard'), '320', '7'],
      ['–', t('team.datasets.runs.fromAssistant'), '1,200', t('team.datasets.runs.failed')],
    ]);
    expect(within(rows[1]!).getByTitle('Timeout')).toBeTruthy();
  });

  it('says when it has not run in the last day', () => {
    render(<RunHistory runs={{ day: { runs: 0, failed: 0, median_ms: null }, runs: [] }} />);
    expect(screen.getByText(t('team.datasets.runs.noneToday'))).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
