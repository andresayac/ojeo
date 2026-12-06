import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_BRIDGE } from '../../../src/pages';
import { listen, posted, send, sent } from './harness';

/*
 * The platform's script in a page made outside the platform: window.platform,
 * which hands the page its data as rows of objects, opens detail lists and
 * downloads through the app, and says how tall the page is. In jsdom the
 * window is its own parent: what the page posts is caught by the harness.
 */

type Platform = {
  version: number;
  ready: Promise<unknown>;
  readonly state: Record<string, unknown> | null;
  onData(fn: (s: Record<string, any>) => void): () => void; // eslint-disable-line @typescript-eslint/no-explicit-any
  drill(name: string, inputs?: Record<string, unknown>, title?: string): void;
  download(source: string): void;
};
const platform = () => (window as unknown as { platform: Platform }).platform;

beforeAll(() => {
  listen();
  new Function(PAGE_BRIDGE)();
});

beforeEach(() => {
  posted.length = 0;
});

describe('the platform’s script in a page', () => {
  it('runs once per page, and the page cannot change it', () => {
    const first = platform();
    new Function(PAGE_BRIDGE)();
    expect(platform()).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('hands the page its data as rows of objects, now and on every change', async () => {
    const seen: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    const stop = platform().onData((s) => seen.push(s));
    expect(seen).toEqual([]);
    expect(platform().state).toBeNull();
    send({
      type: 'pt-page',
      state: {
        data: {
          sales: { columns: [{ name: 'campaign', type: 'String' }, { name: 'n', type: 'UInt64' }], rows: [['Spring', 42], ['Fall', 7]], truncated: true },
          broken: { error: 'The query failed.' },
        },
        filters: { period: { from: '2026-11-01', to: '2026-11-30' } },
        locale: 'es-ES',
        theme: 'dark',
        currency: 'EUR',
        loading: false,
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.data.sales).toEqual({
      columns: [{ name: 'campaign', type: 'String' }, { name: 'n', type: 'UInt64' }],
      rows: [
        { campaign: 'Spring', n: 42 },
        { campaign: 'Fall', n: 7 },
      ],
      truncated: true,
    });
    expect(seen[0]!.data.broken).toEqual({ columns: [], rows: [], truncated: false, error: 'The query failed.' });
    expect(seen[0]).toMatchObject({ locale: 'es-ES', theme: 'dark', currency: 'EUR', loading: false, filters: { period: { from: '2026-11-01' } } });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    await expect(platform().ready).resolves.toBe(seen[0]);

    // A function given later is called at once with the state there is.
    const late = vi.fn();
    platform().onData(late);
    expect(late).toHaveBeenCalledWith(seen[0]);

    // Another window's message is not the platform's; a stopped listener hears nothing more.
    send({ type: 'pt-page', state: { data: {} } }, null);
    expect(seen).toHaveLength(1);
    stop();
    send({ type: 'pt-page', state: { data: {}, theme: 'neon' } });
    expect(seen).toHaveLength(1);
    expect(platform().state).toMatchObject({ theme: 'light', locale: 'en-US', currency: 'USD', data: {} });
    // A page whose own code throws does not stop the others.
    const after = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    platform().onData(() => {
      throw new Error('page bug');
    });
    platform().onData(after);
    send({ type: 'pt-page', state: { data: {} } });
    expect(after).toHaveBeenCalled();
  });

  it('asks the app to open a detail list or download a source, with plain values', () => {
    platform().drill('leads', { campaign: 'Spring', n: 3, none: null, brands: ['North', 'South'] }, 'Leads of Spring');
    platform().download('sales');
    // A list goes one value per line: it fills a list parameter of the detail list's dataset.
    expect(sent('drill')).toEqual([{ type: 'drill', name: 'leads', inputs: { campaign: 'Spring', n: '3', brands: 'North\nSouth' }, title: 'Leads of Spring' }]);
    expect(sent('download')).toEqual([{ type: 'download', source: 'sales' }]);
  });
});
