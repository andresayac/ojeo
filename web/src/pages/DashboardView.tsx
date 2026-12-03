import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type Dashboard, type DashboardData, type DashboardFilter, type FilterValues, type Me } from '../api';
import { relativeTime, t, type MessageKey } from '../i18n';
import { Link, navigate, useLocation } from '../router';

const PRESETS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'last_month', 'this_year', 'custom'] as const;

interface FramePayload {
  html: string;
  data: DashboardData['data'];
  filters: DashboardData['filters'];
  theme: 'light' | 'dark';
  locale: string;
}

/** The sandboxed frame the page is drawn in. It only receives the page and its data. */
function DashboardFrame({ plugins, payload }: { plugins: string[]; payload: FramePayload | null }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(360);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!ref.current || event.source !== ref.current.contentWindow) return;
      const msg = event.data as { type?: string; height?: unknown } | null;
      if (msg?.type === 'ready') setReady(true);
      if (msg?.type === 'height' && typeof msg.height === 'number') setHeight(Math.min(Math.max(msg.height, 120), 30_000));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    // The frame has an opaque origin, so the target origin cannot be named;
    // the message goes to this frame's window only.
    if (ready && payload) ref.current?.contentWindow?.postMessage({ type: 'render', ...payload }, '*');
  }, [ready, payload]);

  return (
    <iframe
      ref={ref}
      className="dash-frame"
      title="Dashboard content"
      sandbox="allow-scripts"
      src={`/frame?plugins=${encodeURIComponent(plugins.join(','))}`}
      style={{ height }}
    />
  );
}

type DateFilter = Extract<DashboardFilter, { type: 'date_range' }>;
type ListFilterDef = Extract<DashboardFilter, { type: 'list' }>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const many = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []);

/** Multi-select chips. The choices come from a data source of the dashboard. */
function ListFilter(props: {
  filter: ListFilterDef;
  values: FilterValues;
  data: DashboardData | null;
  locale: string;
  onChange: (next: FilterValues) => void;
}) {
  const { filter, values, data, locale, onChange } = props;
  const selected = many(values[filter.name]);
  // Choices seen while nothing was selected, so they stay visible after choosing one.
  const remembered = useRef<{ value: string; count?: number }[]>([]);
  const source = data?.data[filter.options.data];
  if (source && !('error' in source) && selected.length === 0) {
    const vi = source.columns.findIndex((c) => c.name === filter.options.column);
    const ci = filter.options.count ? source.columns.findIndex((c) => c.name === filter.options.count) : -1;
    const seen = new Map<string, number | undefined>();
    for (const row of source.rows) {
      const v = row[vi];
      if (v === null || v === undefined || v === '') continue;
      const key = String(v);
      const n = ci >= 0 ? Number(row[ci]) : undefined;
      seen.set(key, n === undefined || Number.isNaN(n) ? seen.get(key) : (seen.get(key) ?? 0) + n);
    }
    remembered.current = [...seen.entries()].map(([value, count]) => (count === undefined ? { value } : { value, count }));
  }
  const fmt = new Intl.NumberFormat(locale);
  const toggle = (value: string) => {
    const next = selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value];
    const out = { ...values };
    if (next.length) out[filter.name] = next;
    else delete out[filter.name];
    onChange(out);
  };
  return (
    <div className="filter list-filter">
      <span className="filter-label">{filter.label ?? filter.name}</span>
      <div className="chips">
        <button
          type="button"
          className={`chip-btn${selected.length === 0 ? ' on' : ''}`}
          aria-pressed={selected.length === 0}
          onClick={() => {
            const out = { ...values };
            delete out[filter.name];
            onChange(out);
          }}
        >
          {t('filter.all')}
        </button>
        {remembered.current.map((o) => (
          <button
            key={o.value}
            type="button"
            className={`chip-btn${selected.includes(o.value) ? ' on' : ''}`}
            aria-pressed={selected.includes(o.value)}
            onClick={() => toggle(o.value)}
          >
            {o.value}
            {o.count !== undefined && selected.length === 0 && <span className="chip-count">{fmt.format(o.count)}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function DateRangeFilter(props: {
  filter: DateFilter;
  values: FilterValues;
  resolved?: { from: string; to: string };
  locale: string;
  onChange: (next: FilterValues) => void;
}) {
  const { filter, values, resolved, locale, onChange } = props;
  const preset = one(values[filter.name]) ?? filter.default ?? 'last_30_days';
  const label = filter.label ?? filter.name;
  const fmt = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }), [locale]);
  const show = (d: string) => fmt.format(new Date(`${d}T00:00:00Z`));

  const set = (patch: Record<string, string | undefined>) => {
    const next = { ...values };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === '') delete next[k];
      else next[k] = v;
    }
    onChange(next);
  };

  return (
    <div className="filter">
      <label className="field inline">
        <span>{label}</span>
        <select
          value={preset}
          onChange={(e) => {
            const p = e.target.value;
            if (p === 'custom') {
              set({ [filter.name]: 'custom', [`${filter.name}.from`]: resolved?.from, [`${filter.name}.to`]: resolved?.to });
            } else {
              set({ [filter.name]: p, [`${filter.name}.from`]: undefined, [`${filter.name}.to`]: undefined });
            }
          }}
        >
          {PRESETS.map((p) => (
            <option key={p} value={p}>
              {t(`filter.${p}` as MessageKey)}
            </option>
          ))}
        </select>
      </label>
      {preset === 'custom' ? (
        <>
          <label className="field inline">
            <span>{t('filter.from')}</span>
            <input
              type="date"
              value={one(values[`${filter.name}.from`]) ?? resolved?.from ?? ''}
              onChange={(e) => set({ [`${filter.name}.from`]: e.target.value })}
            />
          </label>
          <label className="field inline">
            <span>{t('filter.to')}</span>
            <input
              type="date"
              value={one(values[`${filter.name}.to`]) ?? resolved?.to ?? ''}
              onChange={(e) => set({ [`${filter.name}.to`]: e.target.value })}
            />
          </label>
        </>
      ) : (
        resolved && <span className="muted small">{t('filter.range', { from: show(resolved.from), to: show(resolved.to) })}</span>
      )}
    </div>
  );
}

function filterValuesFrom(query: URLSearchParams): FilterValues {
  const out: FilterValues = {};
  for (const [k, v] of query) {
    if (k === 'version' || k === 'fresh') continue;
    const prev = out[k];
    out[k] = prev === undefined ? v : [...many(prev), v];
  }
  return out;
}

function toParams(values: FilterValues): URLSearchParams {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) for (const item of many(v)) params.append(k, item);
  return params;
}

export function DashboardView(props: { name: string; me: Me; team: Me['teams'][number]; theme: 'light' | 'dark' }) {
  const { name, team, theme } = props;
  const { query } = useLocation();
  const version = query.get('version') === 'draft' ? 'draft' : undefined;
  const [dash, setDash] = useState<Dashboard | null | 'missing'>(null);
  const [values, setValues] = useState<FilterValues>(() => filterValuesFrom(query));
  const fresh = useRef(false);
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [visibility, setVisibility] = useState<'private' | 'team'>('team');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let live = true;
    setDash(null);
    api
      .dashboard(name, version)
      .then((d) => {
        if (!live) return;
        setDash(d);
        setVisibility(d.can_publish_team ? 'team' : 'private');
        document.title = `${d.title} · ${t('app.name')}`;
      })
      .catch(() => live && setDash('missing'));
    return () => {
      live = false;
    };
  }, [name, version]);

  const valuesKey = JSON.stringify(values);
  useEffect(() => {
    if (!dash || dash === 'missing') return;
    const controller = new AbortController();
    const params = toParams(values);
    params.set('version', dash.version.kind);
    if (fresh.current) params.set('fresh', '1');
    fresh.current = false;
    setLoading(true);
    setError('');
    api
      .data(name, params)
      .then((d) => {
        if (!controller.signal.aborted) setData(d);
      })
      .catch((err: Error) => !controller.signal.aborted && setError(err.message))
      .finally(() => !controller.signal.aborted && setLoading(false));
    const url = toParams(values);
    if (version) url.set('version', version);
    const qs = url.toString();
    history.replaceState(null, '', `/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dash, valuesKey, reload]);

  const payload = useMemo<FramePayload | null>(
    () =>
      dash && dash !== 'missing' && data
        ? { html: dash.doc.html, data: data.data, filters: data.filters, theme, locale: dash.locale }
        : null,
    [dash, data, theme],
  );

  if (dash === null) return <p className="muted page">{t('app.loading')}</p>;
  if (dash === 'missing') {
    return (
      <div className="empty">
        <p>{t('dash.notFound')}</p>
        <Link href="/" className="btn">
          {t('dash.back')}
        </Link>
      </div>
    );
  }

  const canPublish = dash.version.kind === 'draft' && (dash.can_publish_team || dash.can_publish_private);
  const showSwitch = dash.published && dash.can_edit && dash.unpublished_changes;
  const go = (kind: 'draft' | 'published') => {
    const url = toParams(values);
    if (kind === 'draft') url.set('version', 'draft');
    const qs = url.toString();
    navigate(`/d/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
  };

  const publish = async () => {
    await api.publish(name, visibility);
    setPublishing(false);
    setNotice(t('dash.publish.done'));
    go('published');
  };

  return (
    <section className="page wide">
      <nav className="crumbs">
        <Link href="/">{t('dash.back')}</Link>
      </nav>
      <div className="page-head">
        <div className="stack-tight">
          <h1>{dash.doc.title}</h1>
          <div className="row">
            <span className={`tag ${dash.version.kind === 'draft' ? 'warn' : 'good'}`}>{t(`dash.version.${dash.version.kind}` as MessageKey)}</span>
            <span className="tag">{t(`dash.visibility.${dash.visibility}` as MessageKey)}</span>
            <span className="muted small">
              {t('dash.savedBy', { number: dash.version.number, author: dash.version.author ?? '–', when: relativeTime(dash.version.saved_at) })}
            </span>
          </div>
          {dash.doc.description && <p className="muted">{dash.doc.description}</p>}
        </div>
        <div className="row">
          {showSwitch && (
            <div className="seg" role="group">
              <button type="button" aria-pressed={dash.version.kind === 'published'} onClick={() => go('published')}>
                {t('dash.version.published')}
              </button>
              <button type="button" aria-pressed={dash.version.kind === 'draft'} onClick={() => go('draft')}>
                {t('dash.version.draft')}
              </button>
            </div>
          )}
          {canPublish && (
            <div className="popover-anchor">
              <button type="button" className="btn btn-primary" onClick={() => setPublishing((v) => !v)} aria-expanded={publishing}>
                {t('dash.publish')}
              </button>
              {publishing && (
                <div className="popover" role="dialog" aria-label={t('dash.publish.title')}>
                  <strong>{t('dash.publish.title')}</strong>
                  {dash.can_publish_private && (
                    <label className="radio">
                      <input type="radio" name="vis" checked={visibility === 'private'} onChange={() => setVisibility('private')} />
                      {t('dash.publish.private')}
                    </label>
                  )}
                  {dash.can_publish_team && (
                    <label className="radio">
                      <input type="radio" name="vis" checked={visibility === 'team'} onChange={() => setVisibility('team')} />
                      {t('dash.publish.team', { team: team.name })}
                    </label>
                  )}
                  <div className="row end">
                    <button type="button" className="btn" onClick={() => setPublishing(false)}>
                      {t('dash.publish.cancel')}
                    </button>
                    <button type="button" className="btn btn-primary" onClick={() => void publish()}>
                      {t('dash.publish.confirm')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {dash.version.kind === 'draft' && <p className="notice">{t('dash.draftNotice')}</p>}
      {notice && (
        <p className="notice good" role="status">
          {notice}
        </p>
      )}

      <div className="filter-bar">
        {(dash.doc.filters ?? []).map((f) => {
          if (f.type === 'list') {
            return <ListFilter key={f.name} filter={f} values={values} data={data} locale={dash.locale} onChange={setValues} />;
          }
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
        <div className="filter-status">
          <span className="muted small" role="status">
            {loading ? t('dash.loading') : data ? t('dash.updated', { time: new Date(data.loaded_at).toLocaleTimeString(dash.locale, { hour: '2-digit', minute: '2-digit' }) }) : ''}
          </span>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              fresh.current = true;
              setReload((n) => n + 1);
            }}
            disabled={loading}
          >
            {t('dash.refresh')}
          </button>
        </div>
      </div>

      {error && <p className="form-error">{error}</p>}
      <div className={`frame-wrap${loading ? ' is-loading' : ''}`}>
        <DashboardFrame key={dash.frame_plugins.join(',')} plugins={dash.frame_plugins} payload={payload} />
      </div>
    </section>
  );
}
