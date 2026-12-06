import { useRef, useState, type FormEvent } from 'react';
import { admin, CACHE_CHOICES, type DatasetRuns, type TeamAdmin, type TeamDatasetDetail } from '../api';
import { currentLanguage, keptFor, plural, relativeTime, t } from '../i18n';
import { Link } from '../router';
import { confirmAction, ErrorText, useAction } from '../ui';

/** The platform's own time: offered once, as the default, unless a lead chose it outright. */
const DEFAULT_SECONDS = 300;

/** Where a run came from, in words. */
function sourceText(source: string): string {
  if (source === 'dashboard') return t('team.datasets.runs.fromDashboard');
  if (source === 'run_dataset') return t('team.datasets.runs.fromAssistant');
  return source;
}

/** How a dataset's runs went: the last day, then its latest runs, each with its error if it failed. */
export function RunHistory({ runs }: { runs: DatasetRuns }) {
  const lang = currentLanguage();
  const [all, setAll] = useState(false);
  const shown = all ? runs.runs : runs.runs.slice(0, 10);
  return (
    <section className="dataset-runs stack-tight" aria-label={t('team.datasets.runs.title')}>
      <strong className="small">{t('team.datasets.runs.title')}</strong>
      <span className="muted small">
        {runs.day.runs === 0
          ? t('team.datasets.runs.noneToday')
          : t('team.datasets.runs.day', {
              runs: plural(runs.day.runs, 'count.queries.one', 'count.queries.other', { n: runs.day.runs.toLocaleString(lang) }),
              failed: plural(runs.day.failed, 'count.failed.one', 'count.failed.other', { n: runs.day.failed.toLocaleString(lang) }),
              ms: (runs.day.median_ms ?? 0).toLocaleString(lang),
            })}
      </span>
      {runs.runs.length > 0 && (
        <div className="table-wrap">
          <table className="dataset-runs-table">
            <thead>
              <tr>
                <th scope="col">{t('team.datasets.runs.when')}</th>
                <th scope="col">{t('team.datasets.runs.who')}</th>
                <th scope="col">{t('team.datasets.runs.from')}</th>
                <th scope="col" className="num">
                  {t('team.datasets.runs.ms')}
                </th>
                <th scope="col" className="num">
                  {t('team.datasets.runs.rows')}
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r, i) => (
                <tr key={i} className={r.error ? 'failed' : undefined}>
                  <td>{relativeTime(r.at)}</td>
                  <td>{r.by ?? '–'}</td>
                  <td>{sourceText(r.source)}</td>
                  <td className="num">{r.duration_ms.toLocaleString(lang)}</td>
                  <td className="num">{r.error ? <span title={r.error}>{t('team.datasets.runs.failed')}</span> : (r.rows ?? 0).toLocaleString(lang)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shown.length < runs.runs.length && (
        <button type="button" className="btn btn-small btn-ghost reading-describe" onClick={() => setAll(true)}>
          {t('team.datasets.runs.more', { n: runs.runs.length })}
        </button>
      )}
    </section>
  );
}

/**
 * The team's datasets as its leads review them: where each one is used, who
 * changed it last, and its query. A lead certifies the ones whose rules they
 * checked; the assistant and Claude prefer those over writing new SQL. For
 * each, they choose how long dashboards are served its results before its
 * query runs again.
 */
export function Datasets({ team, data, reload }: { team: string; data: TeamAdmin; reload: () => Promise<void> }) {
  const [open, setOpen] = useState<string | null>(null);
  /** The query of the dataset open for review: shown only under the dataset it is for. */
  const [detail, setDetail] = useState<TeamDatasetDetail | null>(null);
  /** How the open dataset's runs went. */
  const [runs, setRuns] = useState<DatasetRuns | null>(null);
  const asked = useRef(0);
  /** A dataset being renamed, in its own row. */
  const [renaming, setRenaming] = useState<{ name: string; next: string } | null>(null);
  const action = useAction();

  /** Reads a dataset's detail; an answer for one asked before another is dropped. */
  const readDetail = (name: string) => {
    const mine = ++asked.current;
    return action.run(async () => {
      const [d, r] = await Promise.all([admin.dataset(team, name), admin.datasetRuns(team, name)]);
      if (mine === asked.current) {
        setDetail(d);
        setRuns(r);
      }
    });
  };

  const toggle = (name: string) => {
    if (open === name) {
      asked.current++;
      setOpen(null);
      return;
    }
    setOpen(name);
    setDetail(null);
    setRuns(null);
    void readDetail(name);
  };

  const certify = async (name: string, on: boolean) => {
    if (on && !(await confirmAction(t('team.datasets.confirmCertify', { name }), { confirm: t('team.datasets.certify') }))) return;
    void action.run(async () => {
      await admin.certifyDataset(team, name, on);
      await reload();
      if (open === name) await readDetail(name);
    });
  };

  const keep = (name: string, seconds: number | null) =>
    void action.run(async () => {
      await admin.setDatasetCache(team, name, seconds);
      await reload();
    });

  const rename = (e: FormEvent) => {
    e.preventDefault();
    if (!renaming) return;
    const { name } = renaming;
    const next = renaming.next.trim();
    if (!next || next === name) {
      setRenaming(null);
      return;
    }
    void action.run(async () => {
      await admin.renameDataset(team, name, next);
      setRenaming(null);
      if (open === name) setOpen(null);
      await reload();
    });
  };

  const remove = async (name: string) => {
    if (!(await confirmAction(t('team.datasets.confirmDelete', { name }), { danger: true, confirm: t('common.delete') }))) return;
    void action.run(async () => {
      await admin.deleteDataset(team, name);
      if (open === name) setOpen(null);
      await reload();
    });
  };

  const certified = data.datasets.filter((d) => d.certified).length;
  return (
    <div className="panel">
      <h2>{t('team.tab.datasets')}</h2>
      <p className="muted">{t('team.datasets.intro')}</p>
      {data.datasets.length > 0 && (
        <p className="small">
          {t('team.datasets.count', {
            datasets: plural(data.datasets.length, 'team.datasets.total.one', 'team.datasets.total.other'),
            certified: plural(certified, 'team.datasets.certifiedCount.one', 'team.datasets.certifiedCount.other'),
          })}
        </p>
      )}
      <ErrorText>{action.error}</ErrorText>
      {data.datasets.length === 0 && <p className="muted">{t('team.datasets.empty')}</p>}
      <ul className="link-list">
        {data.datasets.map((d) => (
          <li key={d.name} className="dataset-item">
            <div className="stack-tight grow">
              <span className="row">
                <strong>
                  <code>{d.name}</code>
                </strong>
                {d.certified && (
                  <span className="tag good" title={t('team.datasets.certifiedBy', { who: d.certified_by ?? '–', when: d.certified_at ? relativeTime(d.certified_at) : '' })}>
                    {t('team.datasets.certified')}
                  </span>
                )}
              </span>
              {d.description && <span className="small">{d.description}</span>}
              <span className="muted small">
                {t('team.datasets.meta', {
                  connection: d.connection,
                  params: plural(d.parameters, 'count.parameters.one', 'count.parameters.other'),
                  columns: plural(d.columns, 'count.columns.one', 'count.columns.other'),
                  who: d.updated_by ?? '–',
                  when: relativeTime(d.updated_at),
                })}
              </span>
              {(d.based_on.length > 0 || d.base_of.length > 0) && (
                <span className="muted small">
                  {d.based_on.length > 0 && t('team.datasets.basedOn', { names: d.based_on.join(', ') })}
                  {d.based_on.length > 0 && d.base_of.length > 0 && ' · '}
                  {d.base_of.length > 0 && t('team.datasets.baseOf', { names: d.base_of.join(', ') })}
                </span>
              )}
              <span className="muted small">
                {d.used_by.length === 0
                  ? t('team.datasets.unused')
                  : plural(d.used_by.length, 'team.datasets.usedBy.one', 'team.datasets.usedBy.other')}{' '}
                {d.used_by.map((b, i) => (
                  <span key={b.name}>
                    {i > 0 ? ', ' : ''}
                    <Link href={`/d/${encodeURIComponent(b.name)}`}>{b.title}</Link>
                  </span>
                ))}
              </span>
              <label className="field inline dataset-cache">
                <span className="muted small">{t('team.datasets.keep')}</span>
                <select
                  aria-label={t('team.datasets.keepOf', { name: d.name })}
                  value={d.cache_seconds === null ? '' : String(d.cache_seconds)}
                  disabled={action.busy}
                  onChange={(e) => keep(d.name, e.target.value === '' ? null : Number(e.target.value))}
                >
                  <option value="">{t(d.reads_apps ? 'team.datasets.keep.defaultApps' : 'team.datasets.keep.default')}</option>
                  {CACHE_CHOICES.filter((s) => s !== DEFAULT_SECONDS || d.cache_seconds === s).map((s) => (
                    <option key={s} value={s}>
                      {keptFor(s)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <span className="row">
              <button type="button" className="btn btn-small btn-ghost" aria-expanded={open === d.name} onClick={() => toggle(d.name)}>
                {open === d.name ? t('team.datasets.hide') : t('team.datasets.review')}
              </button>
              <button type="button" className={`btn btn-small${d.certified ? ' btn-ghost' : ''}`} disabled={action.busy} onClick={() => void certify(d.name, !d.certified)}>
                {d.certified ? t('team.datasets.uncertify') : t('team.datasets.certify')}
              </button>
              {d.used_by.length === 0 && d.base_of.length === 0 && (
                <>
                  <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => setRenaming({ name: d.name, next: d.name })}>
                    {t('team.datasets.rename')}
                  </button>
                  <button type="button" className="btn btn-small btn-danger" disabled={action.busy} onClick={() => void remove(d.name)}>
                    {t('team.datasets.delete')}
                  </button>
                </>
              )}
            </span>
            {renaming?.name === d.name && (
              <form className="row dataset-detail" onSubmit={rename}>
                <label className="field grow">
                  <span>{t('team.datasets.renameLabel', { name: d.name })}</span>
                  <input
                    autoFocus
                    required
                    pattern="[a-z][a-z0-9_]*"
                    value={renaming.next}
                    onChange={(e) => setRenaming({ name: d.name, next: e.target.value })}
                    onKeyDown={(e) => e.key === 'Escape' && setRenaming(null)}
                  />
                </label>
                <button type="submit" className="btn btn-primary field-button" disabled={action.busy}>
                  {t('team.datasets.rename')}
                </button>
                <button type="button" className="btn btn-ghost field-button" onClick={() => setRenaming(null)}>
                  {t('common.cancel')}
                </button>
              </form>
            )}
            {open === d.name && (
              <div className="dataset-detail">
                {detail?.name !== d.name && !action.error && <p className="muted small">{t('app.loading')}</p>}
                {detail?.name === d.name && (
                  <>
                    {detail.parameters.length > 0 && (
                      <p className="small">
                        <strong>{t('team.datasets.parameters')}</strong>{' '}
                        {detail.parameters.map((p) => `${p.name} (${p.type})${p.description ? `: ${p.description}` : ''}`).join(' · ')}
                      </p>
                    )}
                    <p className="small">
                      <strong>{t('team.datasets.columns')}</strong> {detail.columns.map((c) => c.name).join(', ')}
                    </p>
                    <pre className="sel-sql">{detail.sql}</pre>
                    {runs && <RunHistory runs={runs} />}
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
