import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { DashboardData, DashboardFilter, FilterValues } from '../../../web/src/api';
import { t } from '../../../web/src/i18n';
import { DateRangeFilter, FilterBar, followers, ListFilter, SearchFilter } from '../../../web/src/pages/dashboard/filters';
import { pageData } from './fixtures';

/** The filters above a dashboard: chips from a data source, and date ranges. */

type ListDef = Extract<DashboardFilter, { type: 'list' }>;
const brand: ListDef = { name: 'brand', type: 'list', label: 'Brand', options: { data: 'brands', column: 'brand', count: 'n' } };

const brands = (rows: unknown[][]): DashboardData =>
  pageData({
    data: {
      brands: {
        columns: [
          { name: 'brand', type: 'String' },
          { name: 'n', type: 'UInt64' },
        ],
        rows,
        truncated: false,
      },
    },
  });

function list(values: FilterValues, data: DashboardData | null, filter: ListDef = brand) {
  const onChange = vi.fn<(next: FilterValues) => void>();
  const view = render(<ListFilter filter={filter} values={values} data={data} locale="en-US" onChange={onChange} />);
  const chips = () => Array.from(view.container.querySelectorAll('button')).map((b) => [b.textContent, b.getAttribute('aria-pressed')]);
  const rerender = (v: FilterValues, d: DashboardData | null) => view.rerender(<ListFilter filter={filter} values={v} data={d} locale="en-US" onChange={onChange} />);
  return { onChange, chips, rerender };
}

describe('ListFilter', () => {
  it('offers each value of its source once, with how many it counts', () => {
    const { chips } = list({}, brands([['Acme', 1200], ['Beta', 3], ['Acme', 34], [null, 5], ['', 1], ['Gamma', 'n/a']]));
    expect(chips()).toEqual([
      [t('filter.all'), 'true'],
      ['Acme1,234', 'false'],
      ['Beta3', 'false'],
      ['Gamma', 'false'],
    ]);
  });

  it('picks and drops values, and All drops them all', () => {
    const { onChange } = list({ period: 'this_month', brand: ['Beta'] }, brands([['Acme', 1], ['Beta', 2]]));
    fireEvent.click(screen.getByRole('button', { name: 'Acme' }));
    expect(onChange).toHaveBeenLastCalledWith({ period: 'this_month', brand: ['Beta', 'Acme'] });
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(onChange).toHaveBeenLastCalledWith({ period: 'this_month' });
    fireEvent.click(screen.getByRole('button', { name: t('filter.all') }));
    expect(onChange).toHaveBeenLastCalledWith({ period: 'this_month' });
  });

  it('keeps offering every value after one is picked, though the source then shows only that one', () => {
    const { chips, rerender } = list({}, brands([['Acme', 1], ['Beta', 2]]));
    rerender({ brand: 'Beta' }, brands([['Beta', 2]]));
    // Counts are of the whole list: they are hidden while a value is picked.
    expect(chips()).toEqual([
      [t('filter.all'), 'false'],
      ['Acme', 'false'],
      ['Beta', 'true'],
    ]);
  });

  it('shows a value picked from a link even when the data does not have it', () => {
    const { chips } = list({ brand: ['Zeta'] }, brands([['Acme', 1]]));
    expect(chips().map((c) => c[0])).toEqual([t('filter.all'), 'Acme', 'Zeta']);
    const broken = list({ brand: ['Zeta'] }, pageData({ data: { brands: { error: 'Query failed' } } }), { ...brand, options: { data: 'constructor', column: 'brand' } });
    expect(broken.chips().map((c) => c[0])).toEqual([t('filter.all'), 'Zeta']);
  });
});

describe('DateRangeFilter', () => {
  const period: Extract<DashboardFilter, { type: 'date_range' }> = { name: 'period', type: 'date_range', label: 'Period', default: 'last_7_days' };
  const resolved = { from: '2026-11-01', to: '2026-11-30' };

  function range(values: FilterValues, filter = period) {
    const onChange = vi.fn<(next: FilterValues) => void>();
    render(<DateRangeFilter filter={filter} values={values} resolved={resolved} locale="en-US" onChange={onChange} />);
    return onChange;
  }
  const preset = () => (screen.getByRole('combobox') as HTMLSelectElement).value;

  it('starts from the address, else the filter default, else the last 30 days, and shows the dates it covers', () => {
    range({ period: 'this_month' });
    expect(preset()).toBe('this_month');
    expect(screen.getByText(t('filter.range', { from: 'Nov 1, 2026', to: 'Nov 30, 2026' }))).toBeTruthy();
  });

  it('defaults as the page says', () => {
    range({});
    expect(preset()).toBe('last_7_days');
  });

  it('defaults to the last 30 days when the page says nothing', () => {
    range({}, { name: 'period', type: 'date_range' });
    expect(preset()).toBe('last_30_days');
  });

  it('turns a preset into custom dates that start from the range on screen, and back', () => {
    const onChange = range({ period: 'this_month', brand: 'A' });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'custom' } });
    expect(onChange).toHaveBeenLastCalledWith({ period: 'custom', 'period.from': '2026-11-01', 'period.to': '2026-11-30', brand: 'A' });
  });

  it('changes one end of custom dates, and drops them for a preset', () => {
    const onChange = range({ period: 'custom', 'period.from': '2026-10-01', 'period.to': '2026-10-31' });
    const [from, to] = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'));
    expect([from!.value, to!.value]).toEqual(['2026-10-01', '2026-10-31']);
    fireEvent.change(to!, { target: { value: '2026-10-15' } });
    expect(onChange).toHaveBeenLastCalledWith({ period: 'custom', 'period.from': '2026-10-01', 'period.to': '2026-10-15' });
    fireEvent.change(from!, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ period: 'custom', 'period.to': '2026-10-31' });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'yesterday' } });
    expect(onChange).toHaveBeenLastCalledWith({ period: 'yesterday' });
  });
});

describe('filters that follow others', () => {
  const city: ListDef = { name: 'city', type: 'list', label: 'City', options: { data: 'cities', column: 'brand' } };
  const cities = (rows: unknown[][]): DashboardData =>
    pageData({ data: { cities: { columns: [{ name: 'brand', type: 'String' }], rows, truncated: false } } });

  it('follow the choices they have now, and mark a choice that no longer is one', () => {
    const onChange = vi.fn<(next: FilterValues) => void>();
    const view = render(<ListFilter filter={city} values={{ city: ['Madrid'] }} data={cities([['Madrid'], ['Bilbao']])} locale="en-US" onChange={onChange} follows />);
    // Another country is chosen: Madrid is not among its cities.
    view.rerender(<ListFilter filter={city} values={{ city: ['Madrid'] }} data={cities([['Bogotá'], ['Cali']])} locale="en-US" onChange={onChange} follows />);
    const names = Array.from(view.container.querySelectorAll('button')).map((b) => b.textContent);
    expect(names).toEqual([t('filter.all'), 'Bogotá', 'Cali', 'Madrid']);
    const madrid = screen.getByRole('button', { name: 'Madrid' });
    expect(madrid.classList.contains('stale')).toBe(true);
    expect(madrid.title).toBe(t('filter.stale'));
  });

  it('are cleared when a filter they follow changes, and those that follow them too', () => {
    expect([...followers(['country'], { city: ['country'], district: ['city'], store: ['brand'] })]).toEqual(['city', 'district']);
    const onChange = vi.fn<(next: FilterValues) => void>();
    const filters: DashboardFilter[] = [
      { name: 'country', type: 'list', label: 'Country', options: { data: 'cities', column: 'brand' } },
      city,
    ];
    render(
      <FilterBar
        filters={filters}
        values={{ country: ['ES'], city: ['Madrid'], period: 'this_month' }}
        data={cities([['ES'], ['CO']])}
        locale="en-US"
        onChange={onChange}
        sources={{}}
        status=""
        loading={false}
        onCsv={() => undefined}
        onImage={() => undefined}
        imageBusy={false}
        deps={{ city: ['country'] }}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'CO' })[0]!);
    expect(onChange).toHaveBeenLastCalledWith({ country: ['ES', 'CO'], period: 'this_month' });
  });
});

describe('SearchFilter', () => {
  const q: Extract<DashboardFilter, { type: 'search' }> = { name: 'q', type: 'search', label: 'Customer', placeholder: 'Name or order' };

  it('sends what is typed once typing pauses, and clears it when emptied', () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn<(next: FilterValues) => void>();
      const view = render(<SearchFilter filter={q} values={{ period: 'this_month' }} onChange={onChange} />);
      const box = screen.getByRole('searchbox', { name: 'Customer' }) as HTMLInputElement;
      expect(box.placeholder).toBe('Name or order');
      fireEvent.change(box, { target: { value: 'fib' } });
      fireEvent.change(box, { target: { value: 'fiber ' } });
      expect(onChange).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith({ period: 'this_month', q: 'fiber' });
      view.rerender(<SearchFilter filter={q} values={{ period: 'this_month', q: 'fiber' }} onChange={onChange} />);
      fireEvent.change(box, { target: { value: '' } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onChange).toHaveBeenLastCalledWith({ period: 'this_month' });
      // Set from outside (a link), the box shows it.
      view.rerender(<SearchFilter filter={q} values={{ q: 'acme' }} onChange={onChange} />);
      expect(box.value).toBe('acme');
    } finally {
      vi.useRealTimers();
    }
  });
});
