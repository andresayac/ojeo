import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import { ApiError, downloadFile, errorText, getJson, isApiError, sharing, teamSharing, type DashboardData, type FilterValues, type SharedDashboard } from '../api';
import { relativeTime, t } from '../i18n';
import { chooseDataFormat, ErrorText, Icon, LanguageSelect } from '../ui';
import { useLocation } from '../router';
import { useTabTitle } from '../tabs';
import { DrillPanel } from './dashboard/DrillPanel';
import { FilterBar, filterValuesFrom, toParams, updatedText } from './dashboard/filters';
import { DashboardFrame, type FrameCommand, type FrameRequest } from './dashboard/frame';
import { PageFrame, usePageState } from './dashboard/PageFrame';
import { frameWrapClass, own, useFramePayload, type PageData } from './dashboard/payload';
import { downloadDataUrl, exportName } from './exportPage';

/**
 * A dashboard shared read-only: the published version, with its filters,
 * downloads and detail lists, its queries run as whoever shared it. Opened
 * with a share link (no account needed, its own page), or shared with the
 * person's team by another team of the organization (inside the app).
 *
 * A link may also be shown inside another site (/embed/…): without the
 * platform's bar, with its title and filters unless the site hides them, and
 * telling the site its height so the frame fits it. A signed link's view comes
 * with a token the site's server signed (#jwt=… in the address): it goes with
 * every request, and the filters it fixes are not offered.
 */

/** Where it comes from: a link anyone holding it opens, or another team that shared it with this one. */
export type SharedSource = { kind: 'link'; token: string } | { kind: 'team'; id: string };

/** How a page embedded in another site shows: its title and its filters, unless the site hides them (?title=0, ?filters=0). */
export interface EmbedOptions {
  title: boolean;
  filters: boolean;
}

/** What the address of an embedded page says about how it looks, not about its filters. */
const DISPLAY = ['title', 'filters', 'theme', 'lang'];

/** The token a site's server signed for this view of an embedded page, from the address (#jwt=…). */
function signedToken(): string | undefined {
  const m = /(?:^#|&)jwt=([^&]+)/.exec(location.hash);
  return m ? decodeURIComponent(m[1]!) : undefined;
}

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

export function SharedView({ source, theme, embed }: { source: SharedSource; theme: 'light' | 'dark'; embed?: EmbedOptions | undefined }) {
  const { query } = useLocation();
  const fromTeam = source.kind === 'team';
  // A team's share has no link, password or key: the session says who may open it.
  const token = source.kind === 'link' ? source.token : '';
  // A signed view's token is kept in memory only, and stands in for a password's key.
  const [signed] = useState(() => (embed ? signedToken() : undefined));
  const [key, setKey] = useState<string | undefined>(() => (fromTeam ? undefined : (signed ?? savedKey(token))));
  /**
   * gone: the link does not work (404). failed: it could not be read now, and can be tried again.
   * token: a signed link opened without a valid token (on its own, or after its token expired).
   */
  const [dash, setDash] = useState<SharedDashboard | null | 'gone' | 'password' | 'token' | { failed: string }>(null);
  const [attempt, setAttempt] = useState(0);
  const [values, setValues] = useState<FilterValues>(() => {
    const all = filterValuesFrom(query);
    if (embed) for (const k of DISPLAY) delete all[k];
    return all;
  });
  const [display] = useState(() => DISPLAY.flatMap((k) => (embed && query.get(k) !== null ? [[k, query.get(k)!] as const] : [])));
  const root = useRef<HTMLDivElement>(null);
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
  const base = source.kind === 'link' ? `/api/shared/${encodeURIComponent(token)}` : `/api/team-shares/${encodeURIComponent(source.id)}`;
  const sourceKey = source.kind === 'link' ? `link:${source.token}` : `team:${source.id}`;

  /** The unlock key stopped working (it lasts 12 hours, and not past a restart of the server): the password again. A signed view's token expired: the site's page must be loaded again. */
  const locked = (err?: unknown) => {
    if (signed || (err instanceof ApiError && err.code === 'share.token_needed')) {
      setDash('token');
      return;
    }
    forgetKey(token);
    setKey(undefined);
    setDash('password');
  };

  useEffect(() => {
    let live = true;
    (source.kind === 'link' ? sharing.open(source.token, key) : teamSharing.open(source.id)).then(
      (d) => {
        if (!live) return;
        setDash(d);
      },
      (err: unknown) => {
        if (!live) return;
        if (isApiError(err, 401) && !fromTeam && err instanceof ApiError && err.code === 'share.token_needed') setDash('token');
        else if (isApiError(err, 401) && !fromTeam) {
          if (key) forgetKey(token);
          setDash('password');
        } else if (isApiError(err, 404)) setDash('gone');
        else setDash({ failed: errorText(err, t('app.error')) });
      },
    );
    return () => {
      live = false;
    };
    // The source by its key: the same link or share as a new object reads nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, key, attempt]);

  const page = dash && typeof dash === 'object' && !('failed' in dash) ? dash : null;
  useTabTitle(page?.title);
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
        getJson<DashboardData>(`${base}/data?${params.toString()}`, key, controller.signal)
          .then((d) => {
            if (!controller.signal.aborted) setData({ ...d, tab: forTab, version: shown });
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) return;
            if (isApiError(err, 401)) locked(err);
            else setError(errorText(err, t('app.error')));
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      data ? DATA_DEBOUNCE : 0,
    );
    // The filters stay in a link's address, so it can be passed on as it is seen; an embedded page keeps how it looks, but not its token.
    if (!fromTeam) {
      const url = toParams(values);
      if (activeTab && activeTab !== tabs[0]?.id) url.set('tab', activeTab);
      for (const [k, v] of display) url.set(k, v);
      const qs = url.toString();
      history.replaceState(null, '', `/${embed ? 'embed' : 's'}/${encodeURIComponent(token)}${qs ? `?${qs}` : ''}`);
    }
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // The page and the filters are read through the version shown and their key (a page read again, or the
    // same filters as a new object, asks for nothing); whether data is on screen only sets the wait.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, valuesKey, activeTab, key]);

  const payload = useFramePayload(page, data, { theme, loading, tab: activeTab, version: shown });
  // A page made outside the platform gets the same data, and draws itself.
  const pageState = usePageState(payload, loading);

  // Inside another site's frame: its height, each time it changes, so the site can fit the frame to it.
  useEffect(() => {
    const el = root.current;
    if (!embed || !el || window.parent === window || typeof ResizeObserver === 'undefined') return;
    let last = 0;
    const tell = () => {
      const height = Math.ceil(el.getBoundingClientRect().height);
      if (height === last) return;
      last = height;
      window.parent.postMessage({ type: 'pt-embed-height', height }, '*');
    };
    const observer = new ResizeObserver(tell);
    observer.observe(el);
    tell();
    return () => observer.disconnect();
  }, [embed, dash]);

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
    void (async () => {
      // CSV, or a format a plugin adds (Excel): asked only when there is more than CSV.
      const format = await chooseDataFormat(page.data_formats ?? [], page.doc.data?.[source]?.label ?? source);
      if (!format) return;
      const params = toParams(values);
      if (format.id !== 'csv') params.set('format', format.id);
      await downloadFile(`${base}/csv/${encodeURIComponent(source)}?${params.toString()}`, `${source}.${format.extension}`, key);
    })().catch((err: unknown) => {
      if (isApiError(err, 401)) locked(err);
      else setError(errorText(err, t('app.error')));
    });
  };

  // Inside the app (another team's share), the app's bar and landmarks are around it; inside another site, nothing of the platform's.
  const wrap = fromTeam ? 'page wide team-share' : embed ? 'shared-page embed-page' : 'shared-page';
  const Main = fromTeam ? 'div' : 'main';
  // Inside the app, the app's own bar is above it.
  const header = fromTeam || embed ? null : (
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
      <div className={wrap} ref={root}>
        {header}
        <p className="muted page">{t('app.loading')}</p>
      </div>
    );
  }
  if (typeof dash === 'object' && 'failed' in dash) {
    return (
      <div className={wrap} ref={root}>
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
  if (dash === 'token') {
    return (
      <div className={wrap} ref={root}>
        <div className="empty">
          <h2>{t('embed.token.title')}</h2>
          <p className="muted">{t(signed ? 'embed.token.expired' : 'embed.token.body')}</p>
        </div>
      </div>
    );
  }
  if (dash === 'gone') {
    return (
      <div className={wrap} ref={root}>
        {header}
        <div className="empty">
          <h2>{t(fromTeam ? 'teamShare.gone.title' : 'shared.gone.title')}</h2>
          <p className="muted">{t(fromTeam ? 'teamShare.gone.body' : 'shared.gone.body')}</p>
        </div>
      </div>
    );
  }
  if (dash === 'password') {
    return (
      <div className={wrap} ref={root}>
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

  // Filters the view's token fixes are not offered: they are not the viewer's to change.
  const fixed = new Set(dash.fixed ?? []);
  const offered = (dash.doc.filters ?? []).filter((f) => !fixed.has(f.name) && (!f.tabs || !activeTab || f.tabs.includes(activeTab)));

  return (
    <div className={wrap} ref={root}>
      {header}
      <Main>
        <section className="dash-body">
          {(!embed || embed.title) && (
            <div className="dash-head">
              <h1>{dash.title}</h1>
              <p className="dash-meta">{t(fromTeam ? 'teamShare.meta' : 'shared.meta', { team: dash.team, when: relativeTime(dash.version.saved_at) })}</p>
              {dash.description && <p className="dash-desc">{dash.description}</p>}
            </div>
          )}

          {tabs.length > 0 && (
            <div className="tabs dash-tabs" role="tablist" aria-label={t('dash.tabs')}>
              {tabs.map((x) => (
                <button key={x.id} type="button" role="tab" aria-selected={x.id === activeTab} onClick={() => setTab(x.id)}>
                  {x.label}
                </button>
              ))}
            </div>
          )}

          {(!embed || embed.filters) && (
            <FilterBar
              filters={offered}
              values={values}
              data={data}
              locale={dash.locale}
              onChange={setValues}
              deps={dash.filter_deps}
              sources={dash.doc.data}
              status={loading ? t('dash.loading') : data ? updatedText(data, dash.locale) : ''}
              loading={loading}
              onCsv={downloadCsv}
              onImage={
                dash.page
                  ? undefined
                  : () => {
                      setSnapshotting(true);
                      setCommand((c) => ({ seq: (c?.seq ?? 0) + 1, msg: { type: 'snapshot' } }));
                    }
              }
              imageBusy={snapshotting}
            />
          )}

          <ErrorText>{error}</ErrorText>
          {frameError && <ErrorText>{t('dash.frameError', { message: frameError })}</ErrorText>}
          <div className={frameWrapClass(loading, Boolean(data))} aria-busy={loading}>
            {/* New data over the old: a line moves along the top (the bar above says it in words). */}
            {loading && data && (
              <div className="frame-progress" aria-hidden="true">
                <span />
              </div>
            )}
            {dash.page ? (
              <PageFrame
                page={dash.page}
                state={pageState}
                onRequest={(r) => {
                  if (r.type === 'download') downloadCsv(r.source);
                  else if (own(dash.doc.drill, r.name)) setDrill(r);
                }}
              />
            ) : (
              <DashboardFrame
              // A new script of the team's own components needs a new frame: its policy names the script's hash.
              key={`${dash.frame_plugins.join(',')}|${dash.frame_components?.sha256 ?? ''}`}
              plugins={dash.frame_plugins}
              components={dash.frame_components}
              embed={embed ? token.slice(0, 11) : undefined}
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
            )}
          </div>
          {drill && (
            <DrillPanel
              base={base}
              shareKey={key}
              formats={page?.data_formats}
              request={drill}
              label={own(dash.doc.drill, drill.name)?.label ?? drill.name}
              params={toParams(values)}
              locale={dash.locale}
              onClose={() => setDrill(null)}
            />
          )}
          {!embed && <p className="muted small shared-foot">{t(fromTeam ? 'teamShare.foot' : 'shared.foot', { team: dash.team })}</p>}
        </section>
      </Main>
    </div>
  );
}
