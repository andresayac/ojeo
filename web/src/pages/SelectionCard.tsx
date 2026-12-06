import { useEffect, useState } from 'react';
import { api, type Dashboard, type DashboardData, type FrameSelection, type SourceInfo } from '../api';
import { keptFor, t, type MessageKey } from '../i18n';
import { ErrorText } from '../ui';

/**
 * What the person selected in the drawn dashboard and where it comes from:
 * the block, the data point, its data source and dataset, how fresh the data
 * is and, on request, the query. From here they can ask the assistant about it.
 */

const KINDS: Record<string, MessageKey> = {
  section: 'sel.kind.block',
  table: 'sel.kind.table',
  thead: 'sel.kind.table',
  tbody: 'sel.kind.table',
  tfoot: 'sel.kind.table',
  tr: 'sel.kind.row',
  td: 'sel.kind.cell',
  th: 'sel.kind.cell',
  h2: 'sel.kind.title',
  h3: 'sel.kind.title',
  h4: 'sel.kind.title',
  p: 'sel.kind.text',
  span: 'sel.kind.text',
  strong: 'sel.kind.text',
  em: 'sel.kind.text',
  b: 'sel.kind.text',
  i: 'sel.kind.text',
  small: 'sel.kind.text',
  mark: 'sel.kind.text',
  code: 'sel.kind.text',
  ul: 'sel.kind.list',
  ol: 'sel.kind.list',
  li: 'sel.kind.item',
  details: 'sel.kind.details',
  summary: 'sel.kind.title',
  'pt-kpi': 'sel.kind.kpi',
  'pt-bar-chart': 'sel.kind.barChart',
  'pt-line-chart': 'sel.kind.lineChart',
  'pt-table': 'sel.kind.table',
  'pt-tree': 'sel.kind.tree',
  'pt-combo-chart': 'sel.kind.comboChart',
  'pt-sparkline': 'sel.kind.sparkline',
  'pt-progress': 'sel.kind.progress',
  'pt-pivot': 'sel.kind.pivot',
  'pt-treemap': 'sel.kind.treemap',
  'pt-sankey': 'sel.kind.sankey',
  'pt-scatter': 'sel.kind.scatter',
  'pt-histogram': 'sel.kind.histogram',
  'pt-heatmap': 'sel.kind.heatmap',
  'pt-calendar': 'sel.kind.calendar',
  'pt-timeline': 'sel.kind.timeline',
  'pt-profile': 'sel.kind.profile',
  'pt-map': 'sel.kind.map',
};

export function kindOf(tag: string): string {
  // The tag comes from the page: only the table's own names count ("constructor" is not one).
  const key = Object.hasOwn(KINDS, tag) ? KINDS[tag] : undefined;
  if (key) return t(key);
  return tag.startsWith('pt-') ? t('sel.kind.component') : t('sel.kind.element');
}

/** A short name for the selection, for the chip in the chat: what it is, what it shows and, for a data point, its column. */
export function selectionLabel(s: FrameSelection): string {
  const kind = s.point ? t('sel.kind.point') : kindOf(s.tag);
  const shown = s.text && s.text.length <= 40 ? s.text : '';
  const label = s.point?.label && s.point.label !== shown ? ` · ${s.point.label}` : '';
  return shown ? `${kind} «${shown}»${label}` : `${kind}${label || ` · ${s.block}`}`;
}

function show(value: unknown): string {
  if (value === null || value === undefined || value === '') return '–';
  return String(value);
}

function Values({ row }: { row: Record<string, unknown> }) {
  const entries = Object.entries(row);
  const shown = entries.slice(0, 8);
  return (
    <dl className="sel-values">
      {shown.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{show(v)}</dd>
        </div>
      ))}
      {entries.length > shown.length && <p className="muted small">{t('sel.moreValues', { n: entries.length - shown.length })}</p>}
    </dl>
  );
}

function Source({ dashboard, version, source, loadedAt }: { dashboard: Dashboard; version: 'draft' | 'published' | number; source: string; loadedAt: string | null }) {
  const [info, setInfo] = useState<SourceInfo | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const entry = dashboard.doc.data && Object.hasOwn(dashboard.doc.data, source) ? dashboard.doc.data[source] : undefined;
  useEffect(() => {
    setInfo(null);
    setOpen(false);
  }, [source]);
  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (info) return;
    try {
      setInfo(await api.source(dashboard.name, source, version));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'));
    }
  };
  return (
    <li className="sel-source">
      <strong>{entry?.label ?? source}</strong>
      <span className="muted small">
        {t('sel.dataset', { dataset: entry?.dataset ?? source })}
        {loadedAt ? ` · ${t('sel.loadedAt', { time: new Date(loadedAt).toLocaleTimeString(dashboard.locale, { hour: '2-digit', minute: '2-digit' }) })}` : ''}
      </span>
      <button type="button" className="btn btn-small btn-ghost sel-query-toggle" aria-expanded={open} onClick={() => void toggle()}>
        {open ? t('sel.hideQuery') : t('sel.showQuery')}
      </button>
      {open && (
        <div className="sel-query">
          <ErrorText small>{error}</ErrorText>
          {!info && !error && <p className="muted small">{t('app.loading')}</p>}
          {info?.certified && (
            <p className="small">
              <span className="tag good">{t('team.datasets.certified')}</span> {t('sel.certifiedBy', { who: info.certified_by ?? '–' })}
            </p>
          )}
          {info?.description && <p className="small">{info.description}</p>}
          {info && info.based_on.length > 0 && (
            <p className="small">
              {t('sel.basedOn')}{' '}
              {info.based_on.map((b, i) => (
                <span key={b.name}>
                  {i > 0 ? ', ' : ''}
                  <code>{b.name}</code>
                  {b.certified && <> <span className="tag good">{t('team.datasets.certified')}</span></>}
                </span>
              ))}
            </p>
          )}
          {info && <p className="muted small">{info.cache_seconds === 0 ? t('sel.live') : t('sel.kept', { time: keptFor(info.cache_seconds ?? 300) })}</p>}
          {info && Object.keys(info.params).length > 0 && (
            <p className="muted small">
              {t('sel.params')}{' '}
              {Object.entries(info.params)
                .map(([k, v]) => `${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}`)
                .join(' · ')}
            </p>
          )}
          {info?.sql && <pre className="sel-sql">{info.sql}</pre>}
        </div>
      )}
    </li>
  );
}

export function SelectionCard(props: {
  selection: FrameSelection;
  dashboard: Dashboard;
  data: DashboardData | null;
  canAsk: boolean;
  onAsk: () => void;
  /** Comment on the block of the selection; absent where comments are not written (an earlier version). */
  onComment?: (() => void) | undefined;
  onClear: () => void;
  onPath: (depth: number) => void;
  /** Starts selecting again, from wherever the person is on the page. */
  onSelectAnother: () => void;
  /** Inside a panel that already names it: no title of its own. */
  embedded?: boolean;
}) {
  const { selection: s, dashboard } = props;
  const row = s.point?.row ?? [...s.rows].reverse().find((r): r is Record<string, unknown> => Boolean(r));
  const kind = s.point ? t('sel.kind.point') : kindOf(s.tag);
  return (
    <section className={`sel-card${props.embedded ? ' embedded' : ''}`} aria-label={t('sel.title')}>
      {!props.embedded && (
        <header className="sel-head">
          <strong>{t('sel.title')}</strong>
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onClear} aria-label={t('sel.clear')}>
            ✕
          </button>
        </header>
      )}
      {s.path.length > 1 && (
        <nav className="sel-path" aria-label={t('sel.widen')}>
          {s.path.map((p, i) => (
            <button key={`${p.node}-${i}`} type="button" aria-current={p.current ? 'true' : undefined} onClick={() => props.onPath(i)}>
              {i === 0 ? t('sel.kind.block') : p.tag === 'point' ? t('sel.kind.point') : kindOf(p.tag)}
            </button>
          ))}
        </nav>
      )}
      <p className="sel-what">
        {t('sel.inBlock', { kind, block: s.block })}
        {s.point?.column && <span className="muted small"> · {t('sel.column', { column: s.point.column })}</span>}
      </p>
      {s.text && (
        <p className="sel-text" title={s.text}>
          «{s.text.length > 140 ? `${s.text.slice(0, 139)}…` : s.text}»
        </p>
      )}
      {row && (
        <>
          <p className="subhead">{t('sel.row')}</p>
          <Values row={row} />
        </>
      )}
      {s.sources.length > 0 ? (
        <>
          <p className="subhead">{t('sel.sources')}</p>
          <ul className="sel-sources">
            {s.sources.map((source) => (
              <Source
                key={source}
                dashboard={dashboard}
                version={dashboard.version.kind === 'history' ? dashboard.version.number : dashboard.version.kind}
                source={source}
                loadedAt={props.data?.loaded_at ?? null}
              />
            ))}
          </ul>
        </>
      ) : (
        <p className="muted small">{t('sel.noData')}</p>
      )}
      <div className="row">
        {props.canAsk && (
          <button type="button" className="btn btn-primary btn-small" onClick={props.onAsk}>
            {t('sel.ask')}
          </button>
        )}
        {props.onComment && (
          <button type="button" className="btn btn-small" onClick={props.onComment}>
            {t('sel.comment')}
          </button>
        )}
        <button type="button" className="btn btn-small" onClick={props.onSelectAnother}>
          {t('sel.another')}
        </button>
        {props.embedded && (
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onClear}>
            {t('sel.clear')}
          </button>
        )}
      </div>
    </section>
  );
}
