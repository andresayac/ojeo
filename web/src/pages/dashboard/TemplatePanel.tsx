import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText, type Dashboard } from '../../api';
import { relativeTime, t } from '../../i18n';
import { ErrorText } from '../../ui';

/**
 * In the share tab: offering the dashboard as a template of the team, with
 * what it is good for, so others start their own from it in the gallery. For
 * whoever may share it (its owner, or a lead); it must be published for the
 * team or an area, since a template is offered to those who see it.
 */
export function TemplatePanel({ dash, onChanged }: { dash: Dashboard; onChanged: () => Promise<void> | void }) {
  const offered = dash.template;
  const [note, setNote] = useState(offered?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setNote(offered?.note ?? ''), [offered?.note, dash.name]);

  const ready = dash.published && dash.visibility !== 'private' && !dash.archived;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await onChanged();
    } catch (err) {
      setError(errorText(err, t('app.error')));
    } finally {
      setBusy(false);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api.setTemplate(dash.name, note));
  };

  return (
    <section className="template-panel stack">
      <h3 className="subhead">{t('tpl.panel.title')}</h3>
      {offered ? (
        <p className="small">
          <span className="tag accent">{t('tpl.panel.offered')}</span> {offered.by ? t('tpl.panel.offeredBy', { name: offered.by, when: relativeTime(offered.at) }) : relativeTime(offered.at)}
        </p>
      ) : (
        <p className="muted small">{t('tpl.panel.intro')}</p>
      )}
      {!ready && !offered ? (
        <p className="muted small">{t('tpl.panel.publishFirst')}</p>
      ) : (
        <form className="stack-tight" onSubmit={save}>
          <label className="field">
            <span>{t('tpl.panel.note')}</span>
            <textarea rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('tpl.panel.notePlaceholder')} />
          </label>
          <div className="row">
            <button type="submit" className="btn btn-small btn-primary" disabled={busy || (offered !== null && note.replace(/\s+/g, ' ').trim() === offered.note)}>
              {offered ? t('tpl.panel.saveNote') : t('tpl.panel.offer')}
            </button>
            {offered && (
              <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => void run(() => api.setTemplate(dash.name, null))}>
                {t('tpl.panel.stop')}
              </button>
            )}
          </div>
        </form>
      )}
      {offered && !ready && <p className="muted small">{t('tpl.panel.hidden')}</p>}
      <ErrorText small>{error}</ErrorText>
    </section>
  );
}
