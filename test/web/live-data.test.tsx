import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { Dashboard, DashboardData } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { updatedText } from '../../web/src/pages/dashboard/filters';
import { useDashboardData } from '../../web/src/pages/dashboard/useDashboardData';
import { fakeServer } from './fake-server';

/** Live data (kept a minute or less on the server): the page reads it again by itself while it shows. */

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

const dash = { version: { kind: 'draft', number: 1 }, doc: { tabs: [] } } as unknown as Dashboard;
const answer = (refresh: number | null): DashboardData => ({ filters: {}, data: {}, loaded_at: new Date().toISOString(), refresh_seconds: refresh });
const setVisible = (visible: boolean) => {
  Object.defineProperty(document, 'visibilityState', { value: visible ? 'visible' : 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('a page with live data', () => {
  it('reads it again every few seconds while it shows, and at once when it shows again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = fakeServer({ 'GET /api/dashboards/live/data': () => answer(10) });
    const reads = () => server.to('GET /api/dashboards/live/data').length;
    renderHook(() => useDashboardData({ name: 'live', dash, values: {}, activeTab: undefined }));
    await waitFor(() => expect(reads()).toBe(1));
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => expect(reads()).toBe(2));
    // Not from the server's cache skipped: an ordinary read, which many viewers share.
    expect(server.to('GET /api/dashboards/live/data')[1]!.query.has('fresh')).toBe(false);
    setVisible(false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(reads()).toBe(2);
    setVisible(true);
    await waitFor(() => expect(reads()).toBe(3));
  });

  it('does not, when none of its data is live', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = fakeServer({ 'GET /api/dashboards/still/data': () => answer(null) });
    renderHook(() => useDashboardData({ name: 'still', dash, values: {}, activeTab: undefined }));
    await waitFor(() => expect(server.to('GET /api/dashboards/still/data')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.to('GET /api/dashboards/still/data')).toHaveLength(1);
  });

  it('says it is live, and how often it is read', () => {
    const loaded = new Date(2026, 11, 6, 9, 30, 15).toISOString();
    expect(updatedText({ filters: {}, data: {}, loaded_at: loaded, refresh_seconds: 30 }, 'en-US')).toBe(t('dash.updatedLive', { time: '09:30:15 AM', n: 30 }));
    expect(updatedText({ filters: {}, data: {}, loaded_at: loaded }, 'en-US')).toBe(t('dash.updated', { time: '09:30 AM' }));
  });
});
