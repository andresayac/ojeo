import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Dashboard, FilterValues, TouchEdit } from '../../../web/src/api';
import { useFramePayload, type FramePage, type PageData } from '../../../web/src/pages/dashboard/payload';
import { useDashboardData } from '../../../web/src/pages/dashboard/useDashboardData';
import { useDashboardDoc } from '../../../web/src/pages/dashboard/useDashboardDoc';
import { useDraftHistory } from '../../../web/src/pages/dashboard/useDraftHistory';
import { useFilterAddress } from '../../../web/src/pages/dashboard/useFilterAddress';
import { useFrameSelection } from '../../../web/src/pages/dashboard/useFrameSelection';
import { recentDashboards } from '../../../web/src/shell';
import { Fail, fakeServer, type Request } from '../fake-server';
import { dashboard, pageData } from './fixtures';

/** The hooks the dashboard page is made of. Their API calls go to a fake server. */

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const body = (r: Request) => r.body as Record<string, unknown>;
/** Waits for a hook's answers, checking often: the fake server answers at once. */
const until = (check: () => void) => waitFor(check, { interval: 2 });

describe('useDraftHistory', () => {
  /** A server whose draft moves one version forward with each change, from the base it is given. */
  function drafts(over: { edit?: (r: Request) => unknown; revert?: (r: Request) => unknown } = {}) {
    let next = 0;
    const save = (r: Request) => ({ version: (next = Math.max(next, Number(body(r)['base_version'])) + 1) });
    return fakeServer({
      'POST /api/dashboards/sales/edit': over.edit ?? save,
      'POST /api/dashboards/sales/revert': over.revert ?? save,
    });
  }

  function mount(props: Partial<Parameters<typeof useDraftHistory>[0]> = {}) {
    const settled = vi.fn();
    const hook = renderHook((p: Partial<Parameters<typeof useDraftHistory>[0]>) => useDraftHistory({ name: 'sales', draftVersion: 2, active: true, editing: true, settled, ...props, ...p }), {
      initialProps: {},
    });
    return { ...hook, settled };
  }

  const remove = (block: string): TouchEdit => ({ op: 'remove', block });
  const idle = (result: { current: { busy: boolean } }) => until(() => expect(result.current.busy).toBe(false));

  it('saves an edit on the draft on screen, says so, and puts it on the undo stack', async () => {
    const server = drafts();
    const { result, settled } = mount();
    act(() => result.current.applyEdit(remove('a')));
    expect(result.current.busy).toBe(true);
    expect(result.current.status).toEqual({ kind: 'saving', text: 'Saving…' });
    await idle(result);
    expect(body(server.to('POST /api/dashboards/sales/edit')[0]!)).toEqual({ edit: remove('a'), base_version: 2, copy_label: 'copy' });
    expect(result.current.status).toEqual({ kind: 'saved', text: 'Saved as version 3' });
    expect(result.current.undoSteps).toEqual([{ from: 2, to: 3 }]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(result.current.latestDraft()).toBe(3);
  });

  it('runs changes one after another, each on the draft the one before saved', async () => {
    const server = drafts();
    const { result } = mount();
    act(() => {
      result.current.applyEdit(remove('a'));
      result.current.applyEdit(remove('b'));
      result.current.applyEdit({ op: 'width', block: 'c', width: 'half' });
    });
    await idle(result);
    expect(server.to('POST /api/dashboards/sales/edit').map((r) => body(r)['base_version'])).toEqual([2, 3, 4]);
    expect(result.current.undoSteps).toEqual([
      { from: 2, to: 3 },
      { from: 3, to: 4 },
      { from: 4, to: 5 },
    ]);
  });

  it('applies a typed text to the version the frame drew it on', async () => {
    const server = drafts();
    const { result } = mount({ draftVersion: 5 });
    act(() => result.current.applyEdit({ op: 'text', node: 2, text: 'Hello' }, 4));
    await idle(result);
    expect(body(server.to('POST /api/dashboards/sales/edit')[0]!)['base_version']).toBe(4);
  });

  it('says when a change changed nothing, and keeps nothing to undo', async () => {
    drafts({ edit: (r) => ({ version: body(r)['base_version'] }) });
    const { result } = mount();
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    expect(result.current.status).toEqual({ kind: 'saved', text: 'Nothing changed' });
    expect(result.current.undoSteps).toEqual([]);
  });

  it('drops the undo stack when someone else saved the draft meanwhile', async () => {
    let stale = false;
    drafts({ edit: (r) => (stale ? new Fail(409, 'Someone saved it after you.', 'dashboard.stale') : { version: Number(body(r)['base_version']) + 1 }) });
    const { result, settled } = mount();
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    stale = true;
    act(() => result.current.applyEdit(remove('b')));
    await idle(result);
    expect(result.current.undoSteps).toEqual([]);
    expect(result.current.status).toEqual({ kind: 'error', text: 'Someone saved it after you.' });
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it('undoes and redoes by saving the earlier version as a new draft', async () => {
    const server = drafts();
    const { result } = mount();
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    act(() => result.current.applyEdit(remove('b')));
    await idle(result);
    act(() => result.current.undo());
    await idle(result);
    // Back to version 3, saved as 5 on top of 4.
    expect(body(server.to('POST /api/dashboards/sales/revert')[0]!)).toEqual({ version: 3, base_version: 4 });
    expect(result.current.undoSteps).toEqual([{ from: 2, to: 3 }]);
    expect(result.current.redoSteps).toEqual([{ from: 5, to: 4 }]);
    act(() => result.current.redo());
    await idle(result);
    expect(body(server.to('POST /api/dashboards/sales/revert')[1]!)).toEqual({ version: 4, base_version: 5 });
    expect(result.current.undoSteps).toEqual([
      { from: 2, to: 3 },
      { from: 5, to: 6 },
    ]);
    expect(result.current.redoSteps).toEqual([]);
    // A new change clears what could be redone.
    act(() => result.current.undo());
    await idle(result);
    act(() => result.current.applyEdit(remove('c')));
    await idle(result);
    expect(result.current.redoSteps).toEqual([]);
  });

  it('puts a step back when undoing it failed, unless the draft moved', async () => {
    let failure: Fail | null = null;
    drafts({ revert: (r) => failure ?? { version: Number(body(r)['base_version']) + 1 } });
    const { result } = mount();
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    failure = new Fail(500, 'Database unavailable');
    act(() => result.current.undo());
    await idle(result);
    expect(result.current.undoSteps).toEqual([{ from: 2, to: 3 }]);
    expect(result.current.status).toEqual({ kind: 'error', text: 'Database unavailable' });
    failure = new Fail(409, 'Stale', 'dashboard.stale');
    act(() => result.current.undo());
    await idle(result);
    expect(result.current.undoSteps).toEqual([]);
    expect(result.current.redoSteps).toEqual([]);
  });

  it('forgets its stack when a page read shows the draft moved without it', async () => {
    drafts();
    const { result } = mount();
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    // The page read again after the change: the draft it saved.
    act(() => result.current.reconcile(dashboard({ draft_version: 3 })));
    expect(result.current.undoSteps).toHaveLength(1);
    // An answer read before the change: older, it says nothing.
    act(() => result.current.reconcile(dashboard({ draft_version: 2 })));
    expect(result.current.undoSteps).toHaveLength(1);
    // Someone else saved version 4.
    act(() => result.current.reconcile(dashboard({ draft_version: 4 })));
    expect(result.current.undoSteps).toEqual([]);
    expect(result.current.latestDraft()).toBe(4);
  });

  it('puts the assistant changes on the stack too, but not the first draft of a new dashboard', async () => {
    const server = drafts();
    const { result } = mount();
    act(() => result.current.recordAssistant({ dashboard: 'sales', title: 'Sales', from: 0, to: 1, blocks: { added: [], changed: [], removed: [], settings: false } }));
    expect(result.current.undoSteps).toEqual([]);
    act(() => result.current.recordAssistant({ dashboard: 'sales', title: 'Sales', from: 2, to: 7, blocks: { added: ['a'], changed: [], removed: [], settings: false } }));
    expect(result.current.undoSteps).toEqual([{ from: 2, to: 7 }]);
    // The next change goes on top of what the assistant saved.
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    expect(body(server.to('POST /api/dashboards/sales/edit')[0]!)['base_version']).toBe(7);
  });

  it('answers Ctrl+Z and Ctrl+Y while active, but not in a field nor before there is anything to undo', async () => {
    const server = drafts();
    const { result, rerender } = mount({ editing: false });
    const press = (key: string, more: KeyboardEventInit = {}, target: EventTarget = document.body) =>
      act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, ...more }));
      });
    press('z');
    expect(result.current.keysActive).toBe(false);
    act(() => result.current.applyEdit(remove('a')));
    await idle(result);
    expect(result.current.keysActive).toBe(true);
    const input = document.body.appendChild(document.createElement('input'));
    press('z', {}, input);
    expect(server.to('POST /api/dashboards/sales/revert')).toHaveLength(0);
    press('z');
    await idle(result);
    expect(server.to('POST /api/dashboards/sales/revert')).toHaveLength(1);
    press('y');
    await idle(result);
    expect(server.to('POST /api/dashboards/sales/revert')).toHaveLength(2);
    press('z', { shiftKey: true });
    // A page left behind in a tab does not answer keys.
    rerender({ active: false });
    press('z');
    await idle(result);
    expect(server.to('POST /api/dashboards/sales/revert')).toHaveLength(2);
    input.remove();
  });

  it('changes nothing before the page is read', () => {
    const server = drafts();
    const { result } = mount({ draftVersion: null });
    act(() => result.current.applyEdit(remove('a')));
    expect(result.current.busy).toBe(false);
    expect(server.requests).toEqual([]);
  });
});

describe('useDashboardDoc', () => {
  function mount(version?: string) {
    const onRead = vi.fn();
    const hook = renderHook(() => useDashboardDoc({ name: 'sales', version, team: 'demo/spain', onRead }));
    return { ...hook, onRead };
  }

  it('reads the page, remembers it among the dashboards opened lately, and reads it again on demand', async () => {
    const server = fakeServer({ 'GET /api/dashboards/sales': () => dashboard({ title: 'Sales 2026' }) });
    const { result, onRead } = mount('draft');
    expect(result.current.dash).toBeNull();
    await until(() => expect(result.current.dash).not.toBeNull());
    expect(server.requests[0]!.query.get('version')).toBe('draft');
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    expect(recentDashboards('demo/spain')[0]).toMatchObject({ name: 'sales', title: 'Sales 2026' });
    act(() => result.current.reload());
    await until(() => expect(onRead).toHaveBeenCalledTimes(2));
  });

  it('says there is no such dashboard only when the first read is refused', async () => {
    fakeServer({ 'GET /api/dashboards/sales': () => new Fail(404, 'Not found') });
    const { result } = mount();
    await until(() => expect(result.current.dash).toBe('missing'));

    let answer: unknown = dashboard();
    fakeServer({ 'GET /api/dashboards/sales': () => answer });
    const shown = mount();
    await until(() => expect(shown.result.current.dash).not.toBeNull());
    answer = new Fail(403, 'Not yours any more');
    act(() => shown.result.current.reload());
    await until(() => expect(shown.result.current.error).toBe('Not yours any more'));
    expect(shown.result.current.dash).toMatchObject({ name: 'sales' });
  });

  it('says why a read failed, so it can be tried again', async () => {
    fakeServer({ 'GET /api/dashboards/sales': () => new Response('', { status: 502 }) });
    const { result } = mount();
    await until(() => expect(result.current.error).toBe('Something went wrong. Try again.'));
    expect(result.current.dash).toBeNull();
  });
});

describe('useDashboardData', () => {
  const tabs = [
    { id: 't1', label: 'One' },
    { id: 't2', label: 'Two' },
    { id: 't3', label: 'Three' },
  ];

  function mount(dash: Dashboard | null, values: FilterValues = {}, activeTab: string | undefined = undefined) {
    return renderHook((p: { dash: Dashboard | null; values: FilterValues; activeTab: string | undefined }) => useDashboardData({ name: 'sales', ...p }), {
      initialProps: { dash, values, activeTab },
    });
  }

  const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('asks for the data of the version and tab on screen at once, and later ones after a pause', async () => {
    vi.useFakeTimers();
    const server = fakeServer({ 'GET /api/dashboards/sales/data': () => pageData() });
    const dash = dashboard({ doc: { tabs } });
    const { result, rerender } = mount(dash, { period: 'last_7_days' }, 't1');
    expect(result.current.loading).toBe(true);
    await flush();
    expect(server.requests.map((r) => r.query.toString())).toEqual(['period=last_7_days&version=draft&tab=t1']);
    expect(result.current.data).toMatchObject({ tab: 't1', version: 'draft:2' });
    expect(result.current.loading).toBe(false);
    expect(result.current.params().toString()).toBe('period=last_7_days&version=draft');

    // The same filters as a new object ask for nothing.
    rerender({ dash, values: { period: 'last_7_days' }, activeTab: 't1' });
    // Picking several chips in a row asks once.
    rerender({ dash, values: { period: 'last_7_days', brand: ['A'] }, activeTab: 't1' });
    await flush(100);
    rerender({ dash, values: { period: 'last_7_days', brand: ['A', 'B'] }, activeTab: 't1' });
    await flush(249);
    expect(server.to('GET /api/dashboards/sales/data').filter((r) => r.query.get('tab') === 't1')).toHaveLength(1);
    await flush(1);
    expect(server.requests.at(-1)!.query.getAll('brand')).toEqual(['A', 'B']);
  });

  it('stops waiting for data nobody will see', async () => {
    vi.useFakeTimers();
    const pending: Request[] = [];
    fakeServer({ 'GET /api/dashboards/sales/data': (r) => (pending.push(r), new Promise(() => undefined)) });
    const dash = dashboard();
    const { rerender } = mount(dash, { period: 'a' });
    await flush();
    rerender({ dash, values: { period: 'b' }, activeTab: undefined });
    expect(pending[0]!.signal!.aborted).toBe(true);
  });

  it('reads past the server cache on refresh, and says how long it has been waiting', async () => {
    vi.useFakeTimers();
    let slow = false;
    const server = fakeServer({ 'GET /api/dashboards/sales/data': () => (slow ? new Promise(() => undefined) : pageData()) });
    const { result } = mount(dashboard());
    await flush();
    slow = true;
    act(() => result.current.refresh());
    await flush(250);
    expect(server.requests.at(-1)!.query.get('fresh')).toBe('1');
    await flush(2600);
    expect(result.current.waited).toBe(2);
    expect(result.current.loading).toBe(true);
  });

  it('says why the data could not be read', async () => {
    vi.useFakeTimers();
    fakeServer({ 'GET /api/dashboards/sales/data': () => new Fail(400, 'The dataset failed: column x does not exist') });
    const { result } = mount(dashboard());
    await flush();
    expect(result.current.error).toBe('The dataset failed: column x does not exist');
    expect(result.current.loading).toBe(false);
  });

  it('loads the other tabs quietly once the tab on screen has its data, once each', async () => {
    vi.useFakeTimers();
    const server = fakeServer({ 'GET /api/dashboards/sales/data': () => pageData() });
    const dash = dashboard({ doc: { tabs } });
    const { rerender } = mount(dash, {}, 't1');
    await flush();
    await flush(1500);
    expect(server.requests.map((r) => r.query.get('tab'))).toEqual(['t1', 't2', 't3']);
    // Back on a tab already read: nothing is read twice.
    rerender({ dash, values: {}, activeTab: 't2' });
    await flush(250);
    await flush(1500);
    expect(server.requests.map((r) => r.query.get('tab'))).toEqual(['t1', 't2', 't3', 't2', 't1']);
  });

  it('waits for the page before asking for anything', async () => {
    vi.useFakeTimers();
    const server = fakeServer({});
    const { result } = mount(null);
    await flush(1000);
    expect(server.requests).toEqual([]);
    expect(result.current.loading).toBe(false);
  });
});

describe('useFramePayload', () => {
  const page = (over: Partial<FramePage> = {}): FramePage => ({ frame_html: '<section data-block="a"></section>', locale: 'en-US', currency: 'EUR', doc: {}, ...over });
  type Props = { page: FramePage | null; data: PageData | null; loading: boolean; version?: string; highlight?: string[]; rev?: number };
  const mount = (initialProps: Props) =>
    renderHook((p: Props) => useFramePayload(p.page, p.data, { theme: 'light', loading: p.loading, version: p.version, highlight: p.highlight, rev: p.rev, tab: 't1' }), { initialProps });

  it('draws placeholders while the first data loads, then the page with its data', () => {
    const { result, rerender } = mount({ page: page(), data: null, loading: true });
    expect(result.current).toMatchObject({ skeleton: true, tab: 't1', data: {} });
    const data = { ...pageData(), tab: 't2', version: 'draft:2' };
    rerender({ page: page({ doc: { look: { accent: 'teal' } } }), data, loading: false, version: 'draft:2', highlight: ['a'], rev: 2 });
    expect(result.current).toEqual({
      html: page().frame_html,
      data: data.data,
      filters: {},
      theme: 'light',
      locale: 'en-US',
      tab: 't2',
      highlight: ['a'],
      look: { accent: 'teal' },
      currency: 'EUR',
      rev: 2,
    });
  });

  it('makes no new payload for a page read again unchanged, which would redraw every chart', () => {
    const data = { ...pageData(), version: 'draft:2' };
    const { result, rerender } = mount({ page: page({ doc: { look: { accent: 'teal' } } }), data, loading: false, version: 'draft:2', highlight: ['a'] });
    const first = result.current;
    rerender({ page: page({ doc: { look: { accent: 'teal' } } }), data, loading: true, version: 'draft:2', highlight: ['a'] });
    expect(result.current).toBe(first);
  });

  it('keeps what it drew until the data of the version on screen comes', () => {
    const data = { ...pageData(), version: 'draft:2' };
    const { result, rerender } = mount({ page: page(), data, loading: false, version: 'draft:2' });
    const first = result.current;
    rerender({ page: page({ frame_html: '<section data-block="b"></section>' }), data, loading: true, version: 'draft:3' });
    expect(result.current).toBe(first);
    rerender({ page: page(), data: null, loading: false, version: 'draft:3' });
    expect(result.current).toBeNull();
  });
});

describe('useFilterAddress', () => {
  it('opens with the filters and tab of its address, and writes changes back silently', async () => {
    history.replaceState(null, '', '/d/sales?period=last_7_days&tab=t2&version=draft');
    const tabs = [
      { id: 't1', label: 'One' },
      { id: 't2', label: 'Two' },
    ];
    const query = new URLSearchParams(location.search);
    const { result, rerender } = renderHook((p: { shownVersion: string }) => useFilterAddress({ name: 'sales', query, version: 'draft', tabs, shownVersion: p.shownVersion }), {
      initialProps: { shownVersion: '' },
    });
    expect(result.current.values).toEqual({ period: 'last_7_days' });
    expect(result.current.activeTab).toBe('t2');
    rerender({ shownVersion: 'draft:2' });
    act(() => result.current.setValues({ period: 'this_month', brand: ['A'] }));
    expect(location.pathname + location.search).toBe('/d/sales?period=this_month&brand=A&version=draft&tab=t2');
    // The first tab is the page's own: no need to name it.
    act(() => result.current.setTab('t1'));
    expect(location.search).toBe('?period=this_month&brand=A&version=draft');
    // An unknown tab is the first.
    act(() => result.current.setTab('t9'));
    expect(result.current.activeTab).toBe('t1');
    const before = history.length;
    act(() => result.current.open(null));
    expect(location.search).toBe('?period=this_month&brand=A');
    expect(history.length).toBe(before + 1);
  });
});

describe('useFrameSelection', () => {
  it('numbers each command for the frame, and clears a selection here and there', () => {
    const { result } = renderHook(() => useFrameSelection());
    act(() => result.current.tell({ type: 'select-path', depth: 1 }));
    expect(result.current.command).toEqual({ seq: 1, msg: { type: 'select-path', depth: 1 } });
    act(() => result.current.setSelection({ node: 1, block: 'a', tag: 'td', text: '', rows: [], sources: [], attributes: {}, path: [] }));
    act(() => result.current.clear());
    expect(result.current.selection).toBeNull();
    expect(result.current.command).toEqual({ seq: 2, msg: { type: 'select-clear' } });
  });
});
