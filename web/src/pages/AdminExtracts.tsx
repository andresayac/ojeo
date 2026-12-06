import { useState } from 'react';
import { Pause, Play, RefreshCw } from 'lucide-react';
import { admin, EXTRACT_EVERY, EXTRACT_KEEP, type DatasetExtract, type ExtractMode } from '../api';
import { currentLanguage, plural, relativeTime, t } from '../i18n';
import { confirmAction, ErrorText, Icon, useAction, useLoad, WarnTag } from '../ui';

/**
 * Scheduled extracts (FUE-13): a team lead has a dataset saved on a schedule
 * into a table of imported files, as they may read it: each run added with
 * its time (a history of what only exists now), or replacing the table (a
 * copy of a slow source). The table is read like any imported one.
 */

/** How often, in words. */
function everyText(minutes: number): string {
  if (minutes < 60) return t('ext.every.minutes', { n: minutes });
  if (minutes < 1440) return plural(minutes / 60, 'ext.every.hours.one', 'ext.every.hours.other');
  return t('ext.every.day');
}

export function Extracts({ team, datasets }: { team: string; datasets: string[] }) {
  const { data, error, reload } = useLoad(() => admin.extracts(team), [team]);
  const [adding, setAdding] = useState(false);
  const action = useAction();
  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return null;
  const lang = currentLanguage();
  const act = (work: () => Promise<unknown>) =>
    void action.run(async () => {
      await work();
      await reload();
    });
  return (
    <div className="panel">
      <h2>{t('ext.title')}</h2>
      <p className="muted">{t('ext.intro')}</p>
      <ErrorText>{action.error}</ErrorText>
      {data.extracts.length === 0 && !adding && <p className="muted small">{t('ext.none')}</p>}
      {data.extracts.length > 0 && (
        <div className="table-wrap">
          <table className="admin-table">
            <caption className="sr-only">{t('ext.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('ext.col.what')}</th>
                <th scope="col">{t('ext.col.how')}</th>
                <th scope="col">{t('ext.col.last')}</th>
                <th scope="col">
                  <span className="sr-only">{t('ext.col.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.extracts.map((e: DatasetExtract) => (
                <tr key={e.id}>
                  <td>
                    <div className="stack-tight">
                      <span>
                        <code>{e.dataset}</code> → <code>{e.table}</code>
                      </span>
                      <span className="muted small">{t('ext.by', { who: e.created_by ?? '—' })}</span>
                    </div>
                  </td>
                  <td className="small">
                    {t(e.mode === 'append' ? 'ext.mode.append' : 'ext.mode.replace')} · {everyText(e.every_minutes)}
                    {e.keep_days ? ` · ${t('ext.keeps', { n: e.keep_days })}` : ''}
                    {e.paused ? (
                      <>
                        {' '}
                        <span className="tag">{t('ext.paused')}</span>
                      </>
                    ) : e.next_run_at ? (
                      <div className="muted">{t('ext.next', { when: new Date(e.next_run_at).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }) })}</div>
                    ) : null}
                  </td>
                  <td className="small">
                    {e.last_status === null ? (
                      <span className="muted">{t('ext.never')}</span>
                    ) : e.last_status === 'ok' ? (
                      <span>
                        <span className="tag good">{t('ext.ok')}</span> {relativeTime(e.last_run_at!)} ·{' '}
                        {plural(e.last_rows ?? 0, 'ext.rows.one', 'ext.rows.other', { n: (e.last_rows ?? 0).toLocaleString(lang) })}
                      </span>
                    ) : (
                      <div className="stack-tight">
                        <span>
                          <WarnTag>{t('ext.failed')}</WarnTag> {relativeTime(e.last_run_at!)}
                        </span>
                        <span className="muted app-call-error">{e.last_error}</span>
                      </div>
                    )}
                  </td>
                  <td className="actions">
                    <button type="button" className="btn btn-small" disabled={action.busy} onClick={() => act(() => admin.runExtract(team, e.id))}>
                      <Icon icon={RefreshCw} />
                      {t('ext.run')}
                      <span className="sr-only"> {e.table}</span>
                    </button>
                    <button type="button" className="btn btn-small btn-ghost" disabled={action.busy} onClick={() => act(() => admin.updateExtract(team, e.id, { paused: !e.paused }))}>
                      <Icon icon={e.paused ? Play : Pause} />
                      {t(e.paused ? 'ext.resume' : 'ext.pause')}
                      <span className="sr-only"> {e.table}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      disabled={action.busy}
                      onClick={async () => {
                        if (!(await confirmAction(t('ext.confirmDelete', { table: e.table }), { danger: true, confirm: t('common.delete') }))) return;
                        act(() => admin.deleteExtract(team, e.id));
                      }}
                    >
                      {t('common.delete')}
                      <span className="sr-only"> {e.table}</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding ? (
        <NewExtract
          team={team}
          datasets={datasets}
          onDone={async () => {
            setAdding(false);
            await reload();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        datasets.length > 0 && (
          <div>
            <button type="button" className="btn" onClick={() => setAdding(true)}>
              {t('ext.new')}
            </button>
          </div>
        )
      )}
    </div>
  );
}

function NewExtract(props: { team: string; datasets: string[]; onDone: () => Promise<void>; onCancel: () => void }) {
  const first = props.datasets[0] ?? '';
  const [form, setForm] = useState<{ dataset: string; table: string; mode: ExtractMode; every: number; keep: number }>({
    dataset: first,
    table: `${first}_history`.slice(0, 63),
    mode: 'append',
    every: 15,
    keep: 30,
  });
  const action = useAction();
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const made = await admin.createExtract(props.team, {
            dataset: form.dataset,
            table: form.table,
            mode: form.mode,
            every_minutes: form.every,
            ...(form.mode === 'append' ? { keep_days: form.keep } : {}),
          });
          // Its first run at once, to see that it works.
          await admin.runExtract(props.team, made.extract.id);
          await props.onDone();
        });
      }}
    >
      <h3>{t('ext.new')}</h3>
      <div className="row">
        <label className="field">
          <span>{t('ext.dataset')}</span>
          <select
            value={form.dataset}
            onChange={(e) => setForm({ ...form, dataset: e.target.value, table: `${e.target.value}_${form.mode === 'append' ? 'history' : 'copy'}`.slice(0, 63) })}
          >
            {props.datasets.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label className="field grow">
          <span>{t('ext.table')}</span>
          <input required pattern="[a-z][a-z0-9_]{0,62}" value={form.table} onChange={(e) => setForm({ ...form, table: e.target.value })} />
        </label>
      </div>
      <fieldset className="field">
        <legend>{t('ext.mode')}</legend>
        {(['append', 'replace'] as const).map((m) => (
          <label key={m} className="check">
            <input type="radio" name="extract-mode" checked={form.mode === m} onChange={() => setForm({ ...form, mode: m })} />
            <span>
              <strong>{t(m === 'append' ? 'ext.mode.append' : 'ext.mode.replace')}</strong>
              <span className="muted small"> — {t(m === 'append' ? 'ext.mode.appendHint' : 'ext.mode.replaceHint')}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="row">
        <label className="field">
          <span>{t('ext.every')}</span>
          <select value={form.every} onChange={(e) => setForm({ ...form, every: Number(e.target.value) })}>
            {EXTRACT_EVERY.map((m) => (
              <option key={m} value={m}>
                {everyText(m)}
              </option>
            ))}
          </select>
        </label>
        {form.mode === 'append' && (
          <label className="field">
            <span>{t('ext.keep')}</span>
            <select value={form.keep} onChange={(e) => setForm({ ...form, keep: Number(e.target.value) })}>
              {EXTRACT_KEEP.map((d) => (
                <option key={d} value={d}>
                  {t('ext.days', { n: d })}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="muted small">{t('ext.asYou')}</p>
      <ErrorText>{action.error}</ErrorText>
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={action.busy || !form.dataset}>
          {action.busy ? t('ext.running') : t('ext.create')}
        </button>
        <button type="button" className="btn btn-ghost" onClick={props.onCancel}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}
