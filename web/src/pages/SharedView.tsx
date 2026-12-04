import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ApiError, sharing, type DashboardData, type FilterValues, type SharedDashboard } from '../api';
import { relativeTime, t } from '../i18n';
import { LanguageSelect } from '../ui';
import { useLocation } from '../router';
import {
  DashboardFrame,
  DateRangeFilter,
  DrillPanel,
  filterValuesFrom,
  frameWrapClass,
  ListFilter,
  skeletonPayload,
  toParams,
  type FramePayload,
  type FrameRequest,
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

export function SharedView({ token, theme }: { token: string; theme: 'light' | 'dark' }) {
  const { query } = useLocation();
  const [key, setKey] = useState<string | undefined>(() => savedKey(token));
  const [dash, setDash] = useState<SharedDashboard | null | 'gone' | 'password'>(null);
  const [values, setValues] = useState<FilterValues>(() => filterValuesFrom(query));
  const [tab, setTab] = useState(() => query.get('tab') ?? '');
  const [data, setData] = useState<(DashboardData & { tab?: string | undefined }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [drill, setDrill] = useState<Extract<FrameRequest, { type: 'drill' }> | null>(null);
  const [password, setPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [snapshotting, setSnapshotting] = useState(false);
  const [command, setCommand] = useState<{ seq: number; msg: Record<string, unknown> } | null>(null);
  const base = `/api/shared/${encodeURIComponent(token)}`;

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
        if (err instanceof ApiError && err.status === 401) setDash('password');
        else setDash('gone');
      },
    );
    return () => {
      live = false;
    };
  }, [token, key]);

  const tabs = dash && typeof dash === 'object' ? (dash.doc.tabs ?? []) : [];
  const activeTab = tabs.some((x) => x.id === tab) ? tab : tabs[0]?.id;
  const valuesKey = JSON.stringify(values);

  useEffect(() => {
    if (!dash || typeof dash !== 'object') return;
    const controller = new AbortController();
    const params = toParams(values);
    if (activeTab) params.set('tab', activeTab);
    setLoading(true);
    setError('');
    sharing
      .data(token, params, key)
      .then((d) => !controller.signal.aborted && setData({ ...d, tab: activeTab }))
      .catch((err: Error) => !controller.signal.aborted && setError(err.message))
      .finally(() => !controller.signal.aborted && setLoading(false));
    // The filters stay in the address, so the link can be passed on as it is seen.
    const url = toParams(values);
    if (activeTab && activeTab !== tabs[0]?.id) url.set('tab', activeTab);
    const qs = url.toString();
    history.replaceState(null, '', `/s/${encodeURIComponent(token)}${qs ? `?${qs}` : ''}`);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dash, valuesKey, activeTab]);

  const payload = useMemo<FramePayload | null>(() => {
    if (!dash || typeof dash !== 'object') return null;
    if (!data) return loading ? skeletonPayload(dash, theme, activeTab) : null;
    return {
      html: dash.frame_html,
      data: data.data,
      filters: data.filters,
      theme,
      locale: dash.locale,
      ...(data.tab ? { tab: data.tab } : {}),
      ...(dash.doc.look ? { look: dash.doc.look } : {}),
      currency: dash.currency,
    };
  }, [dash, data, theme, loading, activeTab]);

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
      setUnlockError(err instanceof Error ? err.message : t('app.error'));
    }
  };

  const dataParams = () => {
    const params = toParams(values);
    if (key) params.set('key', key);
    return params;
  };

  const downloadCsv = (source: string) => {
    const a = document.createElement('a');
    a.href = `${base}/csv/${encodeURIComponent(source)}?${dataParams().toString()}`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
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
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
          </label>
          {unlockError && <p className="form-error small">{unlockError}</p>}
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
                sources={loadedSources.map((s) => ({ id: s, label: dash.doc.data?.[s]?.label ?? s }))}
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

          {error && <p className="form-error">{error}</p>}
          <div className={frameWrapClass(loading, Boolean(data))} aria-busy={loading}>
            {/* The first time, the placeholders say it already; the note is for new data over the old. */}
            {loading && data && (
              <div className="frame-loading-dock">
                <div className="frame-loading" role="status">
                  <span className="spinner" aria-hidden="true" />
                  <span>{t('dash.loadingData')}</span>
                </div>
              </div>
            )}
            <DashboardFrame
              key={dash.frame_plugins.join(',')}
              plugins={dash.frame_plugins}
              payload={payload}
              onRequest={(r) => {
                if (r.type === 'download') downloadCsv(r.source);
                else if (dash.doc.drill?.[r.name]) setDrill(r);
              }}
              selecting={false}
              editing={false}
              command={command}
              onSnapshot={(url) => {
                setSnapshotting(false);
                if (url) downloadDataUrl(url, exportName(dash.title, 'png'));
                else setError(t('dash.export.imageFailed'));
              }}
            />
          </div>
          {drill && (
            <DrillPanel
              base={base}
              shareKey={key}
              request={drill}
              label={dash.doc.drill?.[drill.name]?.label ?? drill.name}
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
