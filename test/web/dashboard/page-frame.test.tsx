import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook } from '@testing-library/react';
import type { OutsidePage } from '../../../web/src/api';
import { PageFrame, usePageState, type PageState } from '../../../web/src/pages/dashboard/PageFrame';
import type { FramePayload } from '../../../web/src/pages/dashboard/payload';
import { PAGE_MAX_BYTES, pageUpload } from '../../../web/src/pages/PageUpload';

/*
 * A page made outside the platform, on the app's side: its frame, what it is
 * sent, what it may ask for; and how its files are read for an upload.
 */

const closed: OutsidePage = { src: '/page/abc.def/index.html', sandbox: 'allow-scripts allow-downloads', allowed: false };
const state: PageState = {
  data: { sales: { columns: [{ name: 'n', type: 'UInt64' }], rows: [[1]], truncated: false } },
  filters: {},
  locale: 'es-ES',
  currency: 'EUR',
  theme: 'dark',
  loading: false,
};

function setup(props: { page?: OutsidePage; state?: PageState | null } = {}) {
  const onRequest = vi.fn();
  const all = { page: props.page ?? closed, state: props.state === undefined ? state : props.state, onRequest };
  const view = render(<PageFrame {...all} />);
  const iframe = view.container.querySelector('iframe')!;
  const win = iframe.contentWindow!;
  const toFrame = vi.spyOn(win, 'postMessage').mockImplementation(() => undefined);
  const fromFrame = (data: unknown, source: MessageEventSource | null = win) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, source }));
    });
  const rerender = (next: Partial<typeof all>) => view.rerender(<PageFrame {...all} {...next} />);
  return { iframe, onRequest, toFrame, fromFrame, rerender, sent: () => toFrame.mock.calls.map((c) => c[0]) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PageFrame', () => {
  it('is a frame of the page’s own files, with the sandbox its files are served with', () => {
    const { iframe } = setup();
    expect(iframe.getAttribute('src')).toBe('/page/abc.def/index.html');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.getAttribute('title')).toBe('Page made outside the platform');
    const open = setup({ page: { ...closed, sandbox: 'allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox', allowed: true } });
    expect(open.iframe.getAttribute('sandbox')).toContain('allow-popups');
  });

  it('gives the page its data once it is ready, and again when it changes', () => {
    const f = setup();
    expect(f.sent()).toEqual([]);
    f.fromFrame({ type: 'ready' });
    expect(f.sent()).toEqual([{ type: 'pt-page', state }]);
    f.rerender({ state: { ...state, loading: true } });
    expect(f.sent()).toEqual([
      { type: 'pt-page', state },
      { type: 'pt-page', state: { ...state, loading: true } },
    ]);
    // Another window saying it is ready is not the page.
    const g = setup({ state: null });
    g.fromFrame({ type: 'ready' }, null);
    g.rerender({ state });
    expect(g.sent()).toEqual([]);
  });

  it('takes the page’s height within bounds, and its requests only right after a click', () => {
    const f = setup();
    f.fromFrame({ type: 'height', height: 912.4 });
    expect(f.iframe.style.height).toBe('913px');
    f.fromFrame({ type: 'height', height: 10 ** 7 });
    expect(f.iframe.style.height).toBe('20000px');
    f.fromFrame({ type: 'height', height: 'tall' });
    expect(f.iframe.style.height).toBe('20000px');

    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive: false } });
    f.fromFrame({ type: 'drill', name: 'leads', inputs: { campaign: 'Spring' } });
    expect(f.onRequest).not.toHaveBeenCalled();
    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive: true } });
    f.fromFrame({ type: 'drill', name: 'leads', inputs: { campaign: 'Spring', n: 3 } });
    f.fromFrame({ type: 'download', source: 'sales' });
    f.fromFrame({ type: 'navigate', to: 'https://elsewhere.example' });
    expect(f.onRequest.mock.calls.map((c) => c[0])).toEqual([
      { type: 'drill', name: 'leads', inputs: { campaign: 'Spring' } },
      { type: 'download', source: 'sales' },
    ]);
  });

  it('gets the state from what the dashboard’s frame would draw', () => {
    const payload: FramePayload = { html: '', data: state.data, filters: {}, theme: 'dark', locale: 'es-ES', currency: 'EUR' };
    expect(renderHook(() => usePageState(payload, false)).result.current).toEqual(state);
    expect(renderHook(() => usePageState(null, true)).result.current).toBeNull();
    // The placeholders of a dashboard's first load are not data for a page.
    expect(renderHook(() => usePageState({ ...payload, data: {}, skeleton: true }, true)).result.current).toBeNull();
  });
});

describe('reading a page to upload it', () => {
  const pick = (name: string, text: string, folder = '') => {
    const f = new File([text], name, { type: 'text/plain' });
    if (folder) Object.defineProperty(f, 'webkitRelativePath', { value: `${folder}/${name}` });
    return f;
  };

  it('sends each file by its path, a zip as it is, and nothing over the limit', async () => {
    const files = await pageUpload([pick('index.html', '<h1>Hi</h1>', 'report'), pick('app.js', 'go()', 'report')]);
    expect(files).toEqual({
      files: [
        { path: 'report/index.html', data: btoa('<h1>Hi</h1>') },
        { path: 'report/app.js', data: btoa('go()') },
      ],
    });
    expect(await pageUpload([pick('site.zip', 'PK')])).toEqual({ zip: btoa('PK') });
    const big = new File(['x'], 'big.html');
    Object.defineProperty(big, 'size', { value: PAGE_MAX_BYTES + 1 });
    await expect(pageUpload([big])).rejects.toThrow('The page is larger than 10 MB.');
  });
});
