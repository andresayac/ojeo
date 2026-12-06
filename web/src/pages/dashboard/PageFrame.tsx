import { useEffect, useMemo, useRef, useState } from 'react';
import type { OutsidePage } from '../../api';
import { t } from '../../i18n';
import { frameRequest, userActed, type FrameRequest } from './frame';
import type { FramePayload } from './payload';

/** What a page made outside the platform gets: its data with the filters it was read with, and how to show it. */
export interface PageState {
  data: FramePayload['data'];
  filters: FramePayload['filters'];
  locale: string;
  currency: string;
  theme: 'light' | 'dark';
  /** New data is on its way. */
  loading: boolean;
}

/**
 * The page's state from what the dashboard's frame would draw: the same data,
 * filters and look. The placeholders a dashboard shows while its first data
 * comes are nothing to a page: it waits for the data itself.
 */
export function usePageState(payload: FramePayload | null, loading: boolean): PageState | null {
  return useMemo(
    () =>
      payload && !payload.skeleton
        ? { data: payload.data, filters: payload.filters, locale: payload.locale, currency: payload.currency ?? 'USD', theme: payload.theme, loading }
        : null,
    [payload, loading],
  );
}

/**
 * A page made outside the platform, in a frame of its own. Its files come
 * from an address that sandboxes them (an opaque origin: none of the app's
 * session, cookies or API); the frame's sandbox gives the same flags. The page
 * gets its data from here; it may only ask to open a detail list or download a
 * source, right after a click, and say how tall it is.
 */
export function PageFrame({ page, state, onRequest }: { page: OutsidePage; state: PageState | null; onRequest: (r: FrameRequest) => void }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(480);
  const handler = useRef(onRequest);
  handler.current = onRequest;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!ref.current || event.source !== ref.current.contentWindow) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg['type'] === 'ready') setReady(true);
      else if (msg['type'] === 'height' && typeof msg['height'] === 'number' && Number.isFinite(msg['height'])) {
        setHeight(Math.min(Math.max(Math.ceil(msg['height']), 160), 20_000));
      } else {
        const request = frameRequest(msg);
        if (request && userActed()) handler.current(request);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Other files (another version, an upload): the page starts over and says again when it is ready.
  useEffect(() => setReady(false), [page.src]);

  useEffect(() => {
    // The frame has an opaque origin, so the target origin cannot be named; the message goes to this frame only.
    if (ready && state) ref.current?.contentWindow?.postMessage({ type: 'pt-page', state }, '*');
  }, [ready, state]);

  return (
    <iframe
      ref={ref}
      key={page.src}
      className="dash-frame page-frame"
      title={t('page.frameTitle')}
      sandbox={page.sandbox}
      src={page.src}
      referrerPolicy="no-referrer"
      style={{ height }}
    />
  );
}
