import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import type { DashboardData, DashboardFilter, FilterValues } from '../../api';
import { t, type MessageKey } from '../../i18n';
import { Icon } from '../../ui';
import { ExportMenu } from '../exportPage';
import { own } from './payload';

const PRESETS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'last_month', 'this_year', 'custom'] as const;

type DateFilter = Extract<DashboardFilter, { type: 'date_range' }>;
type ListFilterDef = Extract<DashboardFilter, { type: 'list' }>;
type SearchFilterDef = Extract<DashboardFilter, { type: 'search' }>;

/** How long a search waits for typing to pause before asking for data. */
const SEARCH_DELAY = 400;

/**
 * The filters that follow a changed one, and those that follow them: their
 * choices were read for the old value, so they are cleared with it.
 */
export function followers(changed: string[], deps: Record<string, string[]> | undefined): Set<string> {
  const out = new Set<string>();
  if (!deps) return out;
  const queue = [...changed];
  while (queue.length) {
    const name = queue.shift()!;
    for (const [child, parents] of Object.entries(deps)) {
      if (parents.includes(name) && !out.has(child)) {
        out.add(child);
        queue.push(child);
      }
    }
  }
  return out;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const many = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []);

/** The filters an address carries: every parameter but the page's own (version, refresh, tab, conversation). */
export function filterValuesFrom(query: URLSearchParams): FilterValues {
  const out: FilterValues = {};
  for (const [k, v] of query) {
    if (k === 'version' || k === 'fresh' || k === 'tab' || k === 'chat') continue;
    const prev = out[k];
    out[k] = prev === undefined ? v : [...many(prev), v];
  }
  return out;
}

export function toParams(values: FilterValues): URLSearchParams {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) for (const item of many(v)) params.append(k, item);
  return params;
}

/** When the data on screen was read, as the bar above the page says it. */
export function updatedText(data: DashboardData, locale: string): string {
  const time = new Date(data.loaded_at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', ...(data.refresh_seconds ? { second: '2-digit' } : {}) });
  // Live data says how often it is read again.
  return data.refresh_seconds ? t('dash.updatedLive', { time, n: data.refresh_seconds }) : t('dash.updated', { time });
}

/** Multi-select chips. The choices come from a data source of the dashboard. */
export function ListFilter(props: {
  filter: ListFilterDef;
  values: FilterValues;
  data: DashboardData | null;
  locale: string;
  onChange: (next: FilterValues) => void;
  follows?: boolean | undefined;
}) {
  const { filter, values, data, locale, onChange } = props;
  const selected = many(values[filter.name]);
  /** Its choices follow other filters: a choice made earlier may no longer be one. */
  const follows = props.follows ?? false;
  // Choices seen while nothing was selected, so they stay visible after choosing one
  // (the source may be filtered by this same filter, and then shows only what is chosen).
  const remembered = useRef<{ value: string; count?: number }[]>([]);
  const source = own(data?.data, filter.options.data);
  let read: { value: string; count?: number }[] = [];
  if (source && !('error' in source)) {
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
    read = [...seen.entries()].map(([value, count]) => (count === undefined ? { value } : { value, count }));
    // Choices that follow other filters change with them: what was seen before is not kept.
    if (selected.length === 0 || follows) remembered.current = read;
  }
  // A page opened with a choice made (from a link, a restored tab) has not seen the whole list yet: it shows what
  // the data has now, and whatever is chosen is always there to be unchosen.
  const known = remembered.current.length ? remembered.current : read;
  // A choice no longer among them (the country it was in is no longer chosen) is left out by the server.
  const complete = Boolean(source && !('error' in source) && !source.truncated);
  const stale = (value: string) => follows && complete && !read.some((o) => o.value === value);
  const choices = [...known, ...selected.filter((v) => !known.some((o) => o.value === v)).map((value) => ({ value }))];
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
        {choices.map((o: { value: string; count?: number }) => (
          <button
            key={o.value}
            type="button"
            className={`chip-btn${selected.includes(o.value) ? ' on' : ''}${stale(o.value) ? ' stale' : ''}`}
            aria-pressed={selected.includes(o.value)}
            title={stale(o.value) ? t('filter.stale') : undefined}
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

/** A box to search the data: what is typed goes to the datasets once typing pauses. */
export function SearchFilter(props: { filter: SearchFilterDef; values: FilterValues; onChange: (next: FilterValues) => void }) {
  const { filter, values, onChange } = props;
  const current = one(values[filter.name]) ?? '';
  const [text, setText] = useState(current);
  const latest = useRef({ values, onChange });
  latest.current = { values, onChange };
  // Cleared or set from outside (a filter it follows, a link): the box shows it.
  const sent = useRef(current);
  useEffect(() => {
    if (current !== sent.current) {
      sent.current = current;
      setText(current);
    }
  }, [current]);
  useEffect(() => {
    const value = text.trim();
    if (value === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = value;
      const next = { ...latest.current.values };
      if (value) next[filter.name] = value;
      else delete next[filter.name];
      latest.current.onChange(next);
    }, SEARCH_DELAY);
    return () => clearTimeout(timer);
  }, [text, filter.name]);
  const label = filter.label ?? filter.name;
  return (
    <div className="filter search-filter">
      <label className="field inline">
        <span>{label}</span>
        <span className="search-box">
          <Icon icon={Search} />
          <input type="search" value={text} maxLength={200} placeholder={filter.placeholder ?? t('filter.searchPlaceholder')} onChange={(e) => setText(e.target.value)} />
        </span>
      </label>
    </div>
  );
}

export function DateRangeFilter(props: {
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

/**
 * The bar above a dashboard: its filters, what the data line says (loading, or
 * when the data was read), a refresh for those who may skip the cache, and the
 * downloads (the page as an image, each data source as CSV).
 */
export function FilterBar(props: {
  /** The filters of the tab on screen. */
  filters: DashboardFilter[];
  values: FilterValues;
  data: DashboardData | null;
  locale: string;
  onChange: (next: FilterValues) => void;
  /** The page's data sources with their labels, for the downloads. */
  sources: Record<string, { label?: string | undefined }> | undefined;
  status: string;
  loading: boolean;
  /** Reads the data again, skipping the cache. Without it, no refresh button. */
  onRefresh?: (() => void) | undefined;
  onCsv: (source: string) => void;
  onImage?: (() => void) | undefined;
  imageBusy: boolean;
  /** List filters whose choices follow other filters, and which (filter_deps of the page). */
  deps?: Record<string, string[]> | undefined;
}) {
  const { data, values, locale, deps } = props;
  // A filter that changes clears the choices that follow it, and those that follow them.
  const onChange = (next: FilterValues) => {
    const changed = Object.keys({ ...values, ...next }).filter((k) => JSON.stringify(many(values[k])) !== JSON.stringify(many(next[k])));
    const out = { ...next };
    for (const name of followers(changed, deps)) if (!changed.includes(name)) delete out[name];
    props.onChange(out);
  };
  const loaded = Object.keys(data?.data ?? {}).filter((s) => !('error' in (data?.data[s] ?? {})));
  return (
    <div className="dash-filters">
      <div className="dash-filter-list">
        {props.filters.map((f) => {
          if (f.type === 'list') return <ListFilter key={f.name} filter={f} values={values} data={data} locale={locale} onChange={onChange} follows={Boolean(deps?.[f.name])} />;
          if (f.type === 'search') return <SearchFilter key={f.name} filter={f} values={values} onChange={onChange} />;
          const resolved = data?.filters[f.name];
          return (
            <DateRangeFilter
              key={f.name}
              filter={f}
              values={values}
              {...(resolved && typeof resolved === 'object' && !Array.isArray(resolved) ? { resolved } : {})}
              locale={locale}
              onChange={onChange}
            />
          );
        })}
      </div>
      <div className="dash-data">
        <span className="muted small" role="status">
          {props.status}
        </span>
        {props.onRefresh && (
          <button type="button" className="btn btn-icon btn-ghost" title={t('dash.refresh')} aria-label={t('dash.refresh')} onClick={props.onRefresh} disabled={props.loading}>
            <Icon icon={RefreshCw} {...(props.loading ? { className: 'spin' } : {})} />
          </button>
        )}
        <ExportMenu
          sources={loaded.map((s) => ({ id: s, label: own(props.sources, s)?.label ?? s }))}
          onCsv={props.onCsv}
          onImage={props.onImage}
          imageBusy={props.imageBusy}
          disabled={!data}
        />
      </div>
    </div>
  );
}
