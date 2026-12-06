import { useEffect, useRef, useState } from 'react';
import { api, errorText, type Dashboard, type FilterValues } from '../../api';
import { t } from '../../i18n';
import { toParams } from './filters';
import type { PageData } from './payload';

/** How long a filter waits for the next one before asking for data: picking several chips asks once. */
const DATA_DEBOUNCE = 250;

/** The version a data request is for: draft, published, or an earlier one by number. */
export function versionQuery(dash: Dashboard): string {
  return dash.version.kind === 'history' ? String(dash.version.number) : dash.version.kind;
}

/** The version on screen, as data requests name it; its number changes with each new draft. */
export function shownVersionOf(dash: Dashboard | null): string {
  return dash ? `${versionQuery(dash)}:${dash.version.number}` : '';
}

/**
 * The data of the page on screen, for its filters and its tab. The first data
 * comes at once; later ones wait a moment for the next filter. Once the tab on
 * screen has its data, the other tabs load quietly: the server keeps their data
 * for a few minutes, so switching tabs does not wait again.
 */
export function useDashboardData(o: { name: string; dash: Dashboard | null; values: FilterValues; activeTab: string | undefined }) {
  const { name, dash, values, activeTab } = o;
  const tabs = dash ? (dash.doc.tabs ?? []) : [];
  const fresh = useRef(false);
  const [data, setData] = useState<PageData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  // Seconds spent waiting for the data, shown after a moment.
  const [waited, setWaited] = useState(0);
  const prefetched = useRef(new Set<string>());
  const shownVersion = shownVersionOf(dash);
  const valuesKey = JSON.stringify(values);

  useEffect(() => {
    if (!dash) return;
    const controller = new AbortController();
    const params = toParams(values);
    params.set('version', versionQuery(dash));
    if (activeTab) params.set('tab', activeTab);
    if (fresh.current) params.set('fresh', '1');
    fresh.current = false;
    setLoading(true);
    setError('');
    const forVersion = shownVersion;
    const forTab = activeTab;
    const timer = setTimeout(
      () => {
        api
          .data(name, params, controller.signal)
          .then((d) => {
            // The frame shows the tab its data belongs to, so switching never draws a tab without its data.
            if (!controller.signal.aborted) setData({ ...d, tab: forTab, version: forVersion });
          })
          .catch((err: unknown) => {
            if (!controller.signal.aborted) setError(errorText(err, t('app.error')));
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      data ? DATA_DEBOUNCE : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // The page and the filters are read through the version on screen and their key (a page read again, or
    // the same filters as a new object, asks for nothing); whether data is on screen only sets the wait.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownVersion, valuesKey, reload, activeTab]);

  useEffect(() => {
    if (!loading) {
      setWaited(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - started) / 1000)), 500);
    return () => clearInterval(timer);
  }, [loading]);

  useEffect(() => {
    if (loading || !dash || !data || tabs.length < 2) return;
    const timer = setTimeout(() => {
      for (const tab of tabs) {
        if (tab.id === activeTab) continue;
        const params = toParams(values);
        params.set('version', versionQuery(dash));
        params.set('tab', tab.id);
        const key = params.toString();
        if (prefetched.current.has(key)) continue;
        prefetched.current.add(key);
        void api.data(name, params).catch(() => prefetched.current.delete(key));
      }
    }, 1500);
    return () => clearTimeout(timer);
    // Once per data that arrives: the filters and the tab it was read for are part of it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, data]);

  // Live data (kept a minute or less on the server) is read again by itself, while the page is on screen:
  // from the server's cache, so many people looking at once ask the database (or the application) once.
  const every = data?.refresh_seconds ?? null;
  useEffect(() => {
    if (!every || loading || error) return;
    const timer = setTimeout(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') setReload((n) => n + 1);
    }, every * 1000);
    return () => clearTimeout(timer);
  }, [every, loading, error, data]);
  // A page hidden while it was due is read again as soon as it shows.
  useEffect(() => {
    if (!every) return;
    const back = () => {
      if (document.visibilityState === 'visible' && data && Date.now() - new Date(data.loaded_at).getTime() > every * 1000) setReload((n) => n + 1);
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [every, data]);

  /** Reads the data again, skipping the server's cache. */
  const refresh = () => {
    fresh.current = true;
    setReload((n) => n + 1);
  };

  /** Query for requests about the data on screen (downloads, detail lists): the filters as people see them, and the version. */
  const params = () => {
    const out = toParams(values);
    if (dash) out.set('version', versionQuery(dash));
    return out;
  };

  return { data, loading, error, setError, waited, refresh, params, shownVersion };
}
