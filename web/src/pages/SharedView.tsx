import { useEffect, useState, type FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import { downloadFile, errorText, isApiError, sharing, type FilterValues, type SharedDashboard } from '../api';
import { relativeTime, t } from '../i18n';
import { ErrorText, Icon, LanguageSelect } from '../ui';
import { useLocation } from '../router';
import {
  DashboardFrame,
  DateRangeFilter,
  DrillPanel,
  filterValuesFrom,
  frameWrapClass,
  ListFilter,
  own,
  toParams,
  useFramePayload,
  type FrameCommand,
  type FrameRequest,
  type PageData,
} from './DashboardView';
import { downloadDataUrl, exportName, ExportMenu } from './exportPage';

/**
 * A dashboard opened with a share link: the published version, read-only,
 * with its filters, downloads and detail lists. No account is needed; the
 * platform runs its queries as the person who created the link.
 */

const KEY = (token: string) => `share-key:${token}`;

function savedKey(token: string): string | undefined {
  try {
    return sessionStorage.getItem(KEY(token)) ?? undefined;
  } catch {
    return undefined;
  }
}

function forgetKey(token: string) {
  try {
    sessionStorage.removeItem(KEY(token));
  } catch {
    // Nothing was stored.
  }
}

/** How long a filter waits for the next one before asking for data. */
const DATA_DEBOUNCE = 250;

export function SharedView({ token, theme }: { token: string; theme: 'light' | 'dark' }) {
  const { query } = useLocation();
  const [key, setKey] = useState<string | undefined>(() => savedKey(token));
  /** gone: the link does not work (404). failed: it could not be read now, and can be tried again. */
  const [dash, setDash] = useState<SharedDashboard | null | 'gone' | 'password' | { failed: string }>(null);
  const [attempt, setAttempt] = useState(0);
  const [values, setValues] = useState<FilterValues>(() => filterValuesFrom(query));
  const [tab, setTab] = useState(() => query.get('tab') ?? '');
  const [data, setData] = useState<PageData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [drill, setDrill] = useState<Extract<FrameRequest, { type: 'drill' }> | null>(null);
  const [password, setPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [snapshotting, setSnapshotting] = useState(false);
  const [command, setCommand] = useState<FrameCommand | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const base = `/api/shared/${encodeURIComponent(token)}`;

  /** The unlock key stopped working (it lasts 12 hours, and not past a restart of the server): the password again. */
  const locked = () => {
    forgetKey(token);
    setKey(undefined);
    setDash('password');
  };

  useEffect(() => {
    let live = true;
    sharing.open(token, key).then(
      (d) => {
        if (!live) return;
        setDash(d);
        document.title = `${d.title} · ${t('app.name')}`;
      },
      (err: unknown) => {
        if (!live) return;
        if (isApiError(err, 401)) {
          if (key) forgetKey(token);
          setDash('password');
        } else if (isApiError(err, 404)) setDash('gone');
        else setDash({ failed: errorText(err, t('app.error')) });
      },
    );
    return () => {
      live = false;
    };
  }, [token, key, attempt]);

  const page = dash && typeof dash === 'object' && !('failed' in dash) ? dash : null;
  const tabs = page ? (page.doc.tabs ?? []) : [];
  const activeTab = tabs.some((x) => x.id === tab) ? tab : tabs[0]?.id;
  const valuesKey = JSON.stringify(values);
  const shown = page ? String(page.version.number) : '';

  useEffect(() => {
    if (!page) return;
    const controller = new AbortController();
    const params = toParams(values);
    if (activeTab) params.set('tab', activeTab);
    setLoading(true);
    setError('');
    const forTab = activeTab;
    const timer = setTimeout(
      () => {
        sharing
          .data(token, params, key, controller.signal)
          .then((d) => {
            if (!controller.signal.aborted) setData({ ...d, tab: forTab, version: shown });
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) return;
            if (isApiError(err, 401)) locked();
            else setError(errorText(err, t('app.error')));
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      data ? DATA_DEBOUNCE : 0,
    );
    // The filters stay in the address, so the link can be passed on as it is seen.
    const url = toParams(values);
    if (activeTab && activeTab !== tabs[0]?.id) url.set('tab', activeTab);
    const qs = url.toString();
    history.replaceState(null, '', `/s/${encodeURIComponent(token)}${qs ? `?${qs}` : ''}`);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, valuesKey, activeTab, key]);

  const payload = useFramePayload(page, data, { theme, loading, tab: activeTab, version: shown });

  const unlock = async (e: FormEvent) => {
    e.preventDefault();
    setUnlockError('');
    try {
      const r = await sharing.unlock(token, password);
      try {
        sessionStorage.setItem(KEY(token), r.key);
      } catch {
        // Without storage the key lasts until the page is reloaded.
      }
      setPassword('');
      setKey(r.key);
    } catch (err) {
      setUnlockError(errorText(err, t('app.error')));
    }
  };

  // With a password, the key goes in a header and the file is saved from memory: never in an address.
  const downloadCsv = (source: string) => {
    if (!page || !own(page.doc.data, source)) return;
    void downloadFile(`${base}/csv/${encodeURIComponent(source)}?${toParams(values).toString()}`, `${source}.csv`, key).catch((err: unknown) => {
      if (isApiError(err, 401)) locked();
      else setError(errorText(err, t('app.error')));
    });
  };

  const header = (
    <header className="shared-top">
      <span className="shared-brand">
        <span className="shared-brand-mark" aria-hidden="true" />
        <span>{t('app.name')}</span>
      </span>
      <LanguageSelect className="shared-lang" />
    </header>
  );

  if (dash === null) {
    return (
      <div className="shared-page">
        {header}
        <p className="muted page">{t('app.loading')}</p>
      </div>
    );
  }
  if (typeof dash === 'object' && 'failed' in dash) {
    return (
      <div className="shared-page">
        {header}
        <div className="empty">
          <ErrorText
            action={
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  setDash(null);
                  setAttempt((n) => n + 1);
                }}
              >
                <Icon icon={RefreshCw} />
                {t('common.retry')}
              </button>
            }
          >
            {dash.failed}
          </ErrorText>
        </div>
      </div>
    );
  }
  if (dash === 'gone') {
    return (
      <div className="shared-page">
        {header}
        <div className="empty">
          <h2>{t('shared.gone.title')}</h2>
          <p className="muted">{t('shared.gone.body')}</p>
        </div>
      </div>
    );
  }
  if (dash === 'password') {
    return (
      <div className="shared-page">
        {header}
        <form className="login-card shared-unlock" onSubmit={(e) => void unlock(e)}>
          <h1>{t('shared.password.title')}</h1>
          <p className="muted">{t('shared.password.body')}</p>
          <label className="field">
            <span>{t('shared.password.label')}</span>
            <input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
          </label>
          <ErrorText small>{unlockError}</ErrorText>
          <button type="submit" className="btn btn-primary" disabled={!password}>
            {t('shared.password.open')}
          </button>
        </form>
      </div>
    );
  }

  const loadedSources = Object.keys(data?.data ?? {}).filter((s) => !('error' in (data?.data[s] ?? {})));
  return (
    <div className="shared-page">
      {header}
      <main>
        <section className="dash-body">
          <div className="dash-head">
            <h1>{dash.title}</h1>
            <p className="dash-meta">{t('shared.meta', { team: dash.team, when: relativeTime(dash.version.saved_at) })}</p>
            {dash.description && <p className="dash-desc">{dash.description}</p>}
          </div>

          {tabs.length > 0 && (
            <div className="tabs dash-tabs" role="tablist" aria-label={t('dash.tabs')}>
              {tabs.map((x) => (
                <button key={x.id} type="button" role="tab" aria-selected={x.id === activeTab} onClick={() => setTab(x.id)}>
                  {x.label}
                </button>
              ))}
            </div>
          )}

          <div className="dash-filters">
            <div className="dash-filter-list">
            {(dash.doc.filters ?? []).filter((f) => !f.tabs || !activeTab || f.tabs.includes(activeTab)).map((f) => {
              if (f.type === 'list') return <ListFilter key={f.name} filter={f} values={values} data={data} locale={dash.locale} onChange={setValues} />;
              const resolved = data?.filters[f.name];
              return (
                <DateRangeFilter
                  key={f.name}
                  filter={f}
                  values={values}
                  {...(resolved && !Array.isArray(resolved) ? { resolved } : {})}
                  locale={dash.locale}
                  onChange={setValues}
                />
              );
            })}
            </div>
            <div className="dash-data">
              <span className="muted small" role="status">
                {loading ? t('dash.loading') : data ? t('dash.updated', { time: new Date(data.loaded_at).toLocaleTimeString(dash.locale, { hour: '2-digit', minute: '2-digit' }) }) : ''}
              </span>
              <ExportMenu
                sources={loadedSources.map((s) => ({ id: s, label: own(dash.doc.data, s)?.label ?? s }))}
                onCsv={downloadCsv}
                onImage={() => {
                  setSnapshotting(true);
                  setCommand((c) => ({ seq: (c?.seq ?? 0) + 1, msg: { type: 'snapshot' } }));
                }}
                imageBusy={snapshotting}
                disabled={!data}
              />
            </div>
          </div>

          <ErrorText>{error}</ErrorText>
          {frameError && <ErrorText>{t('dash.frameError', { message: frameError })}</ErrorText>}
          <div className={frameWrapClass(loading, Boolean(data))} aria-busy={loading}>
            {/* New data over the old: a line moves along the top (the bar above says it in words). */}
            {loading && data && (
              <div className="frame-progress" aria-hidden="true">
                <span />
              </div>
            )}
            <DashboardFrame
              key={dash.frame_plugins.join(',')}
              plugins={dash.frame_plugins}
              payload={payload}
              onRequest={(r) => {
                if (r.type === 'download') downloadCsv(r.source);
                else if (own(dash.doc.drill, r.name)) setDrill(r);
              }}
              selecting={false}
              editing={false}
              command={command}
              onError={setFrameError}
              onSnapshot={(url, reason) => {
                setSnapshotting(false);
                if (url) downloadDataUrl(url, exportName(dash.title, 'png'));
                else setError(reason || t('dash.export.imageFailed'));
              }}
            />
          </div>
          {drill && (
            <DrillPanel
              base={base}
              shareKey={key}
              request={drill}
              label={own(dash.doc.drill, drill.name)?.label ?? drill.name}
              params={toParams(values)}
              locale={dash.locale}
              onClose={() => setDrill(null)}
            />
          )}
          <p className="muted small shared-foot">{t('shared.foot')}</p>
        </section>
      </main>
    </div>
  );
}
