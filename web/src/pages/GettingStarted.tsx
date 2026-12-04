import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, gettingStarted, type GettingStartedStatus } from '../api';
import { t, type MessageKey } from '../i18n';
import { Link, useNavigate } from '../router';
import { useTabReturns } from '../tabs';
import { ErrorText } from '../ui';
import { AssistantSettings } from './AdminAssistant';
import { NewConnection } from './AdminTeam';
import { FilesPanel } from './FilesPanel';

/**
 * First run of an installation: its admin names the organization and the
 * first team, and works in that team from then on.
 */
export function Setup({ onDone }: { onDone: () => Promise<void> }) {
  const navigate = useNavigate();
  const [organization, setOrganization] = useState('');
  const [team, setTeam] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await gettingStarted.setup(organization.trim(), team.trim());
      await onDone();
      navigate('/');
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : t('app.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="page setup">
      <form className="panel setup-card" onSubmit={(e) => void submit(e)}>
        <h1>{t('setup.title')}</h1>
        <p className="muted">{t('setup.intro')}</p>
        <label className="field">
          <span>{t('setup.organization')}</span>
          <input value={organization} onChange={(e) => setOrganization(e.target.value)} placeholder={t('setup.organizationHint')} maxLength={80} autoFocus required />
        </label>
        <label className="field">
          <span>{t('setup.team')}</span>
          <input value={team} onChange={(e) => setTeam(e.target.value)} placeholder={t('setup.teamHint')} maxLength={80} required />
        </label>
        <p className="muted small">{t('setup.later')}</p>
        <ErrorText>{error}</ErrorText>
        <div className="row">
          <button type="submit" className="btn btn-primary" disabled={busy || !organization.trim() || !team.trim()}>
            {busy ? t('app.loading') : t('setup.create')}
          </button>
        </div>
      </form>
    </section>
  );
}

/**
 * What is left before the team can make its first dashboard: its data, the
 * assistant's key and the dashboard itself. Each step is done right here, by
 * whoever may do it; the list goes away once all three are done.
 */
export function GettingStarted() {
  const navigate = useNavigate();
  const [status, setStatus] = useState<GettingStartedStatus | null>(null);
  const [open, setOpen] = useState<'connection' | 'files' | 'ai' | null>(null);

  const load = () => gettingStarted.status().then(setStatus, () => setStatus(null));
  // Read again when the home tab comes back in front: what was done in another tab (a connection, the
  // sample data, a first dashboard) shows here too.
  const returns = useTabReturns();
  useEffect(() => {
    void load();
  }, [returns]);

  if (!status || (status.connection && status.ai && status.dashboard)) return null;
  if (!status.can_connect && !status.can_set_ai && status.connection && status.ai) return null;

  const ready = status.connection && status.ai;
  const steps = [
    { key: 'connection' as const, done: status.connection, can: status.can_connect || status.can_import },
    { key: 'ai' as const, done: status.ai, can: status.can_set_ai },
  ];

  return (
    <section className="panel getting-started" aria-label={t('start.title')}>
      <div className="stack-tight">
        <h2>{t('start.title')}</h2>
        <p className="muted small">{t('start.intro')}</p>
      </div>
      <ol className="start-steps">
        {steps.map((s) => (
          <li key={s.key} className={s.done ? 'done' : ''}>
            <div className="row spread">
              <span className="stack-tight">
                <strong>{t(`start.${s.key}.title` as MessageKey)}</strong>
                <span className="muted small">
                  {s.done
                    ? t(`start.${s.key}.done` as MessageKey)
                    : s.key === 'connection' && !status.can_connect && status.can_import
                      ? t('start.connection.fileHint')
                      : s.can
                        ? t(`start.${s.key}.hint` as MessageKey)
                        : t(`start.${s.key}.ask` as MessageKey)}
                </span>
                {s.key === 'connection' && !s.done && status.can_connect && status.can_import && <span className="muted small">{t('start.connection.file')}</span>}
              </span>
              {!s.done && s.can && open === null && (
                <span className="row">
                  {(s.key !== 'connection' || status.can_connect) && (
                    <button type="button" className="btn btn-small" onClick={() => setOpen(s.key)}>
                      {t(`start.${s.key}.go` as MessageKey)}
                    </button>
                  )}
                  {s.key === 'connection' && status.can_import && (
                    <button type="button" className="btn btn-small" onClick={() => setOpen('files')}>
                      {t('start.connection.fileGo')}
                    </button>
                  )}
                </span>
              )}
              {s.done && <span className="tag good">{t('start.doneTag')}</span>}
            </div>
            {open === 'connection' && s.key === 'connection' && (
              <NewConnection
                team={status.team}
                onDone={async () => {
                  setOpen(null);
                  await load();
                }}
                onCancel={() => setOpen(null)}
              />
            )}
            {open === 'files' && s.key === 'connection' && (
              <div className="stack files-choice">
                <FilesPanel
                  compact
                  sample
                  onImported={() => load()}
                  onSample={async (r) => {
                    // The steps say the data is there before the sample dashboard opens.
                    await load();
                    navigate(`/d/${encodeURIComponent(r.dashboard)}`);
                  }}
                />
                <div className="row">
                  <button type="button" className="btn btn-small" onClick={() => setOpen(null)}>
                    {t('start.ai.close')}
                  </button>
                </div>
              </div>
            )}
            {open === 'ai' && s.key === 'ai' && (
              <div className="stack">
                <AssistantSettings org={status.organization} />
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => {
                      setOpen(null);
                      void load();
                    }}
                  >
                    {t('start.ai.close')}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
        <li className={status.dashboard ? 'done' : ''}>
          <div className="row spread">
            <span className="stack-tight">
              <strong>{t('start.dashboard.title')}</strong>
              <span className="muted small">{ready ? t('start.dashboard.hint') : t('start.dashboard.wait')}</span>
            </span>
            {ready ? (
              <Link href="/new" className="btn btn-small btn-primary">
                {t('start.dashboard.go')}
              </Link>
            ) : (
              <button type="button" className="btn btn-small" disabled>
                {t('start.dashboard.go')}
              </button>
            )}
          </div>
        </li>
      </ol>
    </section>
  );
}
