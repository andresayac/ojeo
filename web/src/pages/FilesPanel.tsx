import { useRef, useState, type FormEvent } from 'react';
import { files as filesApi, type FilesState, type ImportedTable, type ImportWarning } from '../api';
import { currentLanguage, plural, t, translateError } from '../i18n';
import { Link } from '../router';
import { confirmAction, ErrorText, formatDate, Notice, useAction, useLoad } from '../ui';

const ACCEPT = '.csv,.tsv,.txt,.xlsx,.json';

/** A table name from a file name, the way the platform would name it. */
export function tableNameFor(fileName: string): string {
  const base = fileName
    .replace(/\.[^.]+$/, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  if (!base) return 'imported_file';
  return /^[a-z]/.test(base) ? base : `t_${base}`;
}

const number = (n: number) => new Intl.NumberFormat(currentLanguage()).format(n);

/**
 * The team's imported files: each one is a table its datasets and dashboards
 * read. Editors and leads import a CSV, Excel or JSON file, replace or delete
 * it, or load the sample data; viewers see the list.
 */
export function FilesPanel(props: {
  /** Without the list of tables, for a step that only imports. */
  compact?: boolean;
  /** Offer the sample data too. */
  sample?: boolean;
  onImported?: (table: ImportedTable & { connection: string }) => void | Promise<void>;
  onSample?: (result: { dashboard: string; created: boolean }) => void | Promise<void>;
}) {
  const { data, error, reload } = useLoad(() => filesApi.list(), []);
  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <p className="muted">{t('app.loading')}</p>;
  if (!data.available) return <p className="muted">{t('files.unavailable')}</p>;
  return (
    <div className="stack">
      {data.can_import && <ImportForm state={data} reload={reload} onImported={props.onImported} />}
      {data.can_import && props.sample && <SampleData reload={reload} onSample={props.onSample} />}
      {!data.can_import && <p className="muted small">{t('files.viewer')}</p>}
      {!props.compact && <TableList state={data} reload={reload} />}
    </div>
  );
}

function ImportForm({ state, reload, onImported }: { state: FilesState; reload: () => Promise<void>; onImported?: ((table: ImportedTable & { connection: string }) => void | Promise<void>) | undefined }) {
  const [file, setFile] = useState<File | null>(null);
  const [table, setTable] = useState('');
  const [replace, setReplace] = useState(false);
  const [done, setDone] = useState<((ImportedTable & { connection: string })) & { warnings?: ImportWarning[] } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const action = useAction();
  const exists = state.tables.some((x) => x.name === table);
  const tooLarge = file ? file.size > state.limits.bytes : false;

  const pick = (f: File | null) => {
    setFile(f);
    setDone(null);
    action.setError('');
    if (f) {
      setTable(tableNameFor(f.name));
      setReplace(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    void action.run(async () => {
      const saved = await filesApi.upload(file, table.trim(), exists && replace);
      setDone(saved);
      setFile(null);
      setTable('');
      setReplace(false);
      if (input.current) input.current.value = '';
      await reload();
      await onImported?.(saved);
    });
  };

  return (
    <form className="stack-tight files-import" onSubmit={submit}>
      <p className="muted small">{t('files.intro', { mb: Math.round(state.limits.bytes / 1024 / 1024), rows: number(state.limits.rows) })}</p>
      <div className="row files-pick">
        <label className="field">
          <span>{t('files.file')}</span>
          <input ref={input} type="file" accept={ACCEPT} onChange={(e) => pick(e.target.files?.[0] ?? null)} />
        </label>
        {file && (
          <label className="field">
            <span>{t('files.table')}</span>
            <input value={table} onChange={(e) => setTable(e.target.value.toLowerCase())} pattern="[a-z][a-z0-9_]{0,62}" maxLength={63} required />
          </label>
        )}
      </div>
      {file && exists && (
        <label className="check">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          <span>{t('files.replace', { name: table })}</span>
        </label>
      )}
      {tooLarge && <ErrorText>{t('files.tooLarge', { mb: Math.round(state.limits.bytes / 1024 / 1024) })}</ErrorText>}
      <ErrorText>{action.error}</ErrorText>
      {done && (
        <Notice tone="good">
          <p>
          {t('files.imported', {
            name: done.name,
            rows: plural(done.rows, 'count.rows.one', 'count.rows.other', { n: number(done.rows) }),
            columns: plural(done.columns.length, 'count.columns.one', 'count.columns.other'),
          })}
          </p>
        </Notice>
      )}
      {done?.warnings?.length ? (
        <Notice tone="warn">
          <p>{t('files.warnings')}</p>
          <ul>
            {done.warnings.map((w) => (
              <li key={w.column}>{translateError(w.message, w.code, w.params)}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {file && (
        <div className="row">
          <button type="submit" className="btn btn-primary btn-small" disabled={action.busy || tooLarge || !table.trim() || (exists && !replace)}>
            {action.busy ? t('files.importing') : exists && replace ? t('files.replaceGo') : t('files.import')}
          </button>
        </div>
      )}
    </form>
  );
}

function SampleData({ reload, onSample }: { reload: () => Promise<void>; onSample?: ((result: { dashboard: string; created: boolean }) => void | Promise<void>) | undefined }) {
  const action = useAction();
  const [done, setDone] = useState<string | null>(null);
  return (
    <div className="stack-tight files-sample">
      <div className="row spread">
        <span className="stack-tight">
          <strong>{t('files.sample.title')}</strong>
          <span className="muted small">{t('files.sample.hint')}</span>
        </span>
        <button
          type="button"
          className="btn btn-small"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              const r = await filesApi.sample();
              setDone(r.dashboard);
              await reload();
              await onSample?.(r);
            })
          }
        >
          {action.busy ? t('files.importing') : done ? t('files.sample.again') : t('files.sample.go')}
        </button>
      </div>
      <ErrorText>{action.error}</ErrorText>
      {done && (
        <Notice tone="good">
          <p>
            {t('files.sample.done')} <Link href={`/d/${encodeURIComponent(done)}`}>{t('files.sample.open')}</Link>
          </p>
        </Notice>
      )}
    </div>
  );
}

function TableList({ state, reload }: { state: FilesState; reload: () => Promise<void> }) {
  const action = useAction();
  if (!state.tables.length) return <p className="muted files-list">{t('files.empty')}</p>;
  return (
    <div className="stack-tight files-list">
      <ErrorText>{action.error}</ErrorText>
      <div className="table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>{t('files.col.table')}</th>
              <th>{t('files.col.file')}</th>
              <th>{t('files.col.rows')}</th>
              <th>{t('files.col.imported')}</th>
              {state.can_import && <th />}
            </tr>
          </thead>
          <tbody>
            {state.tables.map((x) => (
              <tr key={x.name}>
                <td>
                  <strong>{x.name}</strong>
                  <div className="muted small" title={x.columns.map((c) => `${c.name} ${c.type}`).join('\n')}>
                    {t('files.columns', {
                      columns: plural(x.columns.length, 'count.columns.one', 'count.columns.other'),
                      names: x.columns.slice(0, 4).map((c) => c.name).join(', ') + (x.columns.length > 4 ? '…' : ''),
                    })}
                  </div>
                </td>
                <td>{x.file_name}</td>
                <td>{number(x.rows)}</td>
                <td className="small">
                  {formatDate(x.imported_at)}
                  {x.imported_by && <div className="muted">{x.imported_by}</div>}
                </td>
                {state.can_import && (
                  <td className="actions">
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      disabled={action.busy}
                      onClick={async () => {
                        if (!(await confirmAction(t('files.confirmDelete', { name: x.name }), { danger: true, confirm: t('common.delete') }))) return;
                        void action.run(async () => {
                          await filesApi.remove(x.name);
                          await reload();
                        });
                      }}
                    >
                      {t('common.delete')}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {state.connection && <p className="muted small">{t('files.connection', { name: state.connection })}</p>}
    </div>
  );
}

/** The team's imported files, as a page of their own. */
export function FilesPage() {
  return (
    <section className="page">
      <div className="page-head">
        <div>
          <h1>{t('files.title')}</h1>
          <p className="muted">{t('files.subtitle')}</p>
        </div>
      </div>
      <div className="panel">
        <FilesPanel sample />
      </div>
    </section>
  );
}
