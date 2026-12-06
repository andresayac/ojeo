import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { DrillPanel } from '../../../web/src/pages/dashboard/DrillPanel';

/*
 * The rows behind a figure, in a dialog over the page: ids as written, other
 * numbers in the page's language, and a download in each format there is.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rows = {
  label: 'Sales',
  columns: [
    { name: 'lead', type: 'UInt64', title: 'Lead' },
    { name: 'order', type: 'Int64', title: 'Order' },
    { name: 'amount', type: 'Float64', title: 'Amount' },
    { name: 'empty', type: 'String', title: 'Empty' },
  ],
  rows: [
    [845992, 58841, 1234.5, null],
    [845977, 58839, 99, ''],
  ],
  truncated: false,
};

function open(formats?: { id: string; title: string; extension: string }[]) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <DrillPanel
      base="/api/dashboards/sales"
      request={{ type: 'drill', name: 'sales', inputs: { brand: 'North' }, title: 'Valid sales · North' }}
      label="Sales"
      params={new URLSearchParams('period=this_month')}
      locale="es-ES"
      formats={formats}
      onClose={() => undefined}
    />,
  );
  return fetchMock;
}

describe('DrillPanel', () => {
  it('shows ids as written, other numbers in the page’s language, and leaves out empty columns', async () => {
    const fetchMock = open();
    await waitFor(() => expect(screen.getByText('845992')).toBeTruthy());
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('/api/dashboards/sales/drill/sales?period=this_month&in.brand=North');
    expect(screen.getByText('58841')).toBeTruthy();
    expect(screen.getByText('1234,5')).toBeTruthy();
    expect(screen.queryByText('Empty')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Valid sales · North' })).toBeTruthy();
  });

  it('offers each download format a plugin adds next to CSV', async () => {
    open([{ id: 'xlsx', title: 'Excel', extension: 'xlsx' }]);
    await waitFor(() => expect(screen.getByText('845992')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download Excel' })).toBeTruthy();
  });
});
