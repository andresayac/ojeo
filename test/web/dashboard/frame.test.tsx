import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { DashboardFrame, type FrameCommand, type SelectionEvents } from '../../../web/src/pages/dashboard/frame';
import type { FramePayload } from '../../../web/src/pages/dashboard/payload';

/*
 * DashboardFrame, the app's side of the frame: what it sends the frame, and
 * what it takes from it. The frame runs code the assistant wrote, so every
 * message is checked, trimmed, and only taken when it makes sense now.
 */

const payload: FramePayload = { html: '<section data-block="a"></section>', data: {}, filters: {}, theme: 'light', locale: 'en-US', rev: 3 };

type Props = Parameters<typeof DashboardFrame>[0];

function setup(props: Partial<Props> = {}) {
  const events = {
    select: vi.fn<SelectionEvents['select']>(),
    cleared: vi.fn<SelectionEvents['cleared']>(),
    stopped: vi.fn<SelectionEvents['stopped']>(),
    edit: vi.fn<SelectionEvents['edit']>(),
    key: vi.fn<SelectionEvents['key']>(),
    pick: vi.fn<SelectionEvents['pick']>(),
  };
  const handlers = {
    onRequest: vi.fn<Props['onRequest']>(),
    onFocus: vi.fn<NonNullable<Props['onFocus']>>(),
    onSnapshot: vi.fn<NonNullable<Props['onSnapshot']>>(),
    onError: vi.fn<NonNullable<Props['onError']>>(),
  };
  let all: Props = { plugins: ['core', 'funnel'], payload, selecting: false, editing: false, command: null, selection: events, ...handlers, ...props };
  const view = render(<DashboardFrame {...all} />);
  const iframe = view.container.querySelector('iframe')!;
  const win = iframe.contentWindow!;
  const toFrame = vi.spyOn(win, 'postMessage').mockImplementation(() => undefined);
  /** A message from the page inside the frame. */
  const fromFrame = (data: unknown, source: MessageEventSource | null = win) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, source }));
    });
  /** Draws the frame again with some props changed; the others stay as they were last. */
  const rerender = (next: Partial<Props>) => {
    all = { ...all, ...next };
    view.rerender(<DashboardFrame {...all} />);
  };
  const sentToFrame = () => toFrame.mock.calls.map((c) => c[0] as Record<string, unknown>);
  return { iframe, win, events, ...handlers, fromFrame, rerender, sentToFrame, toFrame };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DashboardFrame', () => {
  it('is a sandboxed frame for the plugins of the page', () => {
    const { iframe } = setup();
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('src')).toBe('/frame?plugins=core%2Cfunnel');
    expect(iframe.style.height).toBe('360px');
  });

  it('sends the page once the frame is ready, then each new page and each mode change', () => {
    const f = setup();
    expect(f.sentToFrame()).toEqual([]);
    f.fromFrame({ type: 'ready' });
    expect(f.sentToFrame()).toEqual([
      { type: 'render', ...payload },
      { type: 'select-mode', on: false },
      { type: 'edit-mode', on: false },
    ]);
    f.rerender({ payload: { ...payload, theme: 'dark' }, selecting: true });
    expect(f.sentToFrame().slice(3)).toEqual([
      { type: 'render', ...payload, theme: 'dark' },
      { type: 'select-mode', on: true },
    ]);
    // No page yet (the data is on its way): nothing to draw.
    f.rerender({ payload: null });
    expect(f.sentToFrame()).toHaveLength(5);
  });

  it('listens to its own frame only', () => {
    const f = setup();
    f.fromFrame({ type: 'ready' }, window);
    f.fromFrame({ type: 'ready' }, null);
    expect(f.sentToFrame()).toEqual([]);
  });

  it('grows with the page, within bounds, and scrolls to what the frame points at', () => {
    const f = setup();
    f.fromFrame({ type: 'height', height: 50 });
    expect(f.iframe.style.height).toBe('120px');
    f.fromFrame({ type: 'height', height: 99_999 });
    expect(f.iframe.style.height).toBe('30000px');
    f.fromFrame({ type: 'height', height: '900' });
    expect(f.iframe.style.height).toBe('30000px');
    vi.spyOn(f.iframe, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect);
    f.fromFrame({ type: 'focus', top: 40 });
    f.fromFrame({ type: 'focus', top: Infinity });
    expect(f.onFocus.mock.calls).toEqual([[140, f.iframe]]);
  });

  it('takes a selection only while selecting or something is selected, checked and trimmed', () => {
    const selection = {
      node: 5,
      block: 'Sales',
      tag: 'td',
      text: 'x'.repeat(400),
      rows: [{ a: 1 }, 'not a row', null, { b: 2 }, {}, {}, { c: 3 }],
      sources: ['sales', 42, ...Array.from({ length: 12 }, (_, i) => `s${i}`)],
      attributes: { data: 'sales', bad: 42, onclick: 'x' },
      point: { label: 'Beta', column: 7, row: { campaign: 'Beta' }, extra: 'dropped' },
      path: [{ node: '1', tag: 'section', current: 'yes' }, 'junk', { node: 5, tag: 'td', current: true }],
      script: '<script>',
    };
    const f = setup();
    f.fromFrame({ type: 'select', selection });
    expect(f.events.select).not.toHaveBeenCalled();
    f.rerender({ selecting: true });
    f.fromFrame({ type: 'select', selection });
    f.fromFrame({ type: 'select', selection: { ...selection, node: 1.5 } });
    f.fromFrame({ type: 'select', selection: [] });
    expect(f.events.select).toHaveBeenCalledTimes(1);
    const [taken] = f.events.select.mock.calls[0]!;
    expect(taken).toEqual({
      node: 5,
      block: 'Sales',
      tag: 'td',
      text: 'x'.repeat(300),
      rows: [{ a: 1 }, undefined, undefined, { b: 2 }, {}],
      sources: ['sales', 's0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'],
      attributes: { data: 'sales', onclick: 'x' },
      point: { label: 'Beta', row: { campaign: 'Beta' } },
      path: [
        { node: 1, tag: 'section', current: false },
        { node: 5, tag: 'td', current: true },
      ],
    });
    // Something selected: a wider or narrower selection is taken too.
    f.rerender({ selecting: false, selected: true });
    f.fromFrame({ type: 'select', selection: { node: 1 } });
    expect(f.events.select).toHaveBeenLastCalledWith({ node: 1, block: '', tag: '', text: '', rows: [], sources: [], attributes: {}, path: [] });
    f.fromFrame({ type: 'select-cleared' });
    f.fromFrame({ type: 'select-mode', on: true });
    f.fromFrame({ type: 'select-mode', on: false });
    expect(f.events.cleared).toHaveBeenCalledTimes(1);
    expect(f.events.stopped).toHaveBeenCalledTimes(1);
  });

  it('takes edits, picks and undo keys only in edit mode, and only edits it knows', () => {
    const f = setup();
    f.fromFrame({ type: 'edit', edit: { op: 'remove', block: 'a' }, rev: 3 });
    f.fromFrame({ type: 'edit-pick', block: 'a' });
    f.fromFrame({ type: 'edit-key', key: 'undo' });
    expect(f.events.edit).not.toHaveBeenCalled();
    expect(f.events.pick).not.toHaveBeenCalled();
    expect(f.events.key).not.toHaveBeenCalled();

    f.rerender({ editing: true });
    const edits = [
      { op: 'text', node: 2, text: 'y'.repeat(2500) },
      { op: 'text', node: '2', text: 'x' },
      { op: 'move', block: 'a', target: 'b', place: 'before' },
      { op: 'move', block: 'a', target: 'b', place: 'inside' },
      { op: 'move', block: 'a', target: '', place: 'after' },
      { op: 'width', block: 'a', width: 'half' },
      { op: 'width', block: 'a', width: 'enormous' },
      { op: 'duplicate', block: 'a' },
      { op: 'remove', block: '' },
      { op: 'look', look: { accent: 'blue' } },
      { op: 'assumptions', keep: [] },
      'remove everything',
    ];
    for (const edit of edits) f.fromFrame({ type: 'edit', edit, rev: 3 });
    expect(f.events.edit.mock.calls).toEqual([
      [{ op: 'text', node: 2, text: 'y'.repeat(2000) }, 3],
      [{ op: 'move', block: 'a', target: 'b', place: 'before' }, 3],
      [{ op: 'width', block: 'a', width: 'half' }, 3],
      [{ op: 'duplicate', block: 'a' }, 3],
    ]);
    // A version that is not one is no version.
    for (const rev of [0, -1, 2.5, '3', undefined]) f.fromFrame({ type: 'edit', edit: { op: 'remove', block: 'a' }, rev });
    expect(f.events.edit.mock.calls.slice(4).map((c) => c[1])).toEqual([undefined, undefined, undefined, undefined, undefined]);

    f.fromFrame({ type: 'edit-pick', block: 'b'.repeat(80) });
    f.fromFrame({ type: 'edit-pick', block: 7 });
    expect(f.events.pick.mock.calls).toEqual([['b'.repeat(60)]]);
    f.fromFrame({ type: 'edit-key', key: 'undo' });
    f.fromFrame({ type: 'edit-key', key: 'redo' });
    f.fromFrame({ type: 'edit-key', key: 'delete' });
    expect(f.events.key.mock.calls).toEqual([['undo'], ['redo']]);
  });

  it('says when the page could not be drawn, and when it was drawn again', () => {
    const f = setup();
    f.fromFrame({ type: 'error', message: 'z'.repeat(400) });
    f.fromFrame({ type: 'error', message: 42 });
    f.fromFrame({ type: 'rendered' });
    expect(f.onError.mock.calls).toEqual([['z'.repeat(300)], ['an error in the page'], [null]]);
  });

  it('passes on a download or a detail list right after a click in the page, checked', () => {
    const f = setup();
    f.fromFrame({ type: 'download', source: 'sales' });
    f.fromFrame({ type: 'download', source: 7 });
    f.fromFrame({ type: 'drill', name: 'orders', inputs: { day: '2026-11-05', n: 3, long: 'q'.repeat(600) }, title: 't'.repeat(250) });
    f.fromFrame({ type: 'drill', name: 'orders', inputs: 'all' });
    f.fromFrame({ type: 'drill' });
    f.fromFrame({ type: 'navigate', to: '/admin' });
    expect(f.onRequest.mock.calls).toEqual([
      [{ type: 'download', source: 'sales' }],
      [{ type: 'drill', name: 'orders', inputs: { day: '2026-11-05', long: 'q'.repeat(500) }, title: 't'.repeat(200) }],
      [{ type: 'drill', name: 'orders', inputs: {} }],
    ]);
    // Without a click just before, the page cannot start a download on its own. (jsdom has no user
    // activation at all, and a browser without it is trusted, as before the API existed.)
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: false } });
    try {
      f.fromFrame({ type: 'download', source: 'sales' });
    } finally {
      delete (navigator as { userActivation?: unknown }).userActivation;
    }
    expect(f.onRequest).toHaveBeenCalledTimes(3);
  });

  it('answers the frame asking for its scripts, and passes that on to nobody', async () => {
    const fetchMock = vi.fn(async () => new Response('code'));
    vi.stubGlobal('fetch', fetchMock);
    const f = setup();
    f.fromFrame({ type: 'scripts-needed', scripts: [{ src: '/static/frame/frame.js', v: 'frame-test-1' }] });
    await vi.waitFor(() => expect(f.sentToFrame()).toEqual([{ type: 'scripts', texts: ['code'] }]));
    expect(f.onRequest).not.toHaveBeenCalled();
  });

  it('sends each command once, to the frame that was there when it was given', () => {
    const before: FrameCommand = { seq: 4, msg: { type: 'select-clear' } };
    const f = setup({ command: before });
    f.fromFrame({ type: 'ready' });
    expect(f.sentToFrame().some((m) => m['type'] === 'select-clear')).toBe(false);
    f.rerender({ command: { seq: 5, msg: { type: 'select-path', depth: 1 } } });
    f.rerender({ command: { seq: 5, msg: { type: 'select-path', depth: 1 } }, selecting: true });
    expect(f.sentToFrame().filter((m) => m['type'] === 'select-path')).toEqual([{ type: 'select-path', depth: 1 }]);
  });

  it('waits a while for a picture of the page, and takes only a PNG', () => {
    vi.useFakeTimers();
    const f = setup();
    f.fromFrame({ type: 'ready' });
    // A picture nobody asked for is not taken.
    f.fromFrame({ type: 'snapshot', url: 'data:image/png;base64,AAAA' });
    expect(f.onSnapshot).not.toHaveBeenCalled();

    f.rerender({ command: { seq: 1, msg: { type: 'snapshot' } } });
    expect(f.sentToFrame().at(-1)).toEqual({ type: 'snapshot' });
    f.fromFrame({ type: 'snapshot', url: 'data:image/png;base64,AAAA' });
    f.fromFrame({ type: 'snapshot', url: 'data:image/png;base64,BBBB' });
    expect(f.onSnapshot.mock.calls).toEqual([['data:image/png;base64,AAAA', undefined]]);

    f.rerender({ command: { seq: 2, msg: { type: 'snapshot' } } });
    f.fromFrame({ type: 'snapshot', url: 'javascript:alert(1)', error: 'r'.repeat(400) });
    expect(f.onSnapshot).toHaveBeenLastCalledWith(null, 'r'.repeat(300));

    // A frame that never answers does not leave the download waiting.
    f.rerender({ command: { seq: 3, msg: { type: 'snapshot' } } });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(f.onSnapshot).toHaveBeenLastCalledWith(null);
    expect(f.onSnapshot).toHaveBeenCalledTimes(3);
  });
});

