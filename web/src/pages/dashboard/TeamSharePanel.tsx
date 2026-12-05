import { useEffect, useState, type FormEvent } from 'react';
import { TriangleAlert } from 'lucide-react';
import { errorText, isApiError, teamSharing, type DashboardTeams, type TeamShareMode, type Visibility } from '../../api';
import { relativeTime, t } from '../../i18n';
import { confirmAction, ErrorText, Icon } from '../../ui';

/**
 * Other teams of the organization, in the share tab: which ones the dashboard
 * is shared with and how (with its data, read-only as whoever shared it, or as
 * a template they connect to their own data), and sharing it with another.
 * For whoever may share it (its owner, or a lead); hidden from the rest, and
 * where the organization has no other team.
 */
export function TeamSharePanel({ name, published, visibility }: { name: string; published: boolean; visibility: Visibility }) {
  const [page, setPage] = useState<DashboardTeams | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState('');
  const [team, setTeam] = useState('');
  const [mode, setMode] = useState<TeamShareMode>('data');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    teamSharing.forDashboard(name).then(
      (p) => alive && setPage(p),
      (err: unknown) => {
        if (!alive) return;
        if (isApiError(err, 403)) setHidden(true);
        else setError(errorText(err, t('app.error')));
      },
    );
    return () => {
      alive = false;
    };
    // Published again, for someone else: whether it can be shared may have changed.
  }, [name, published, visibility]);

  if (hidden || (page && page.teams.length === 0)) return null;
  if (!page) {
    return (
      <section className="team-share-panel stack">
        <h3 className="subhead">{t('teamShare.title')}</h3>
        {error ? <ErrorText>{error}</ErrorText> : <p className="muted small">{t('app.loading')}</p>}
      </section>
    );
  }

  const free = page.teams.filter((x) => !page.shares.some((s) => s.team === x.ref));
  const chosen = free.some((x) => x.ref === team) ? team : (free[0]?.ref ?? '');

  const run = async (work: () => Promise<DashboardTeams>) => {
    setBusy(true);
    setError('');
    try {
      setPage(await work());
    } catch (err) {
      setError(errorText(err, t('app.error')));
    } finally {
      setBusy(false);
    }
  };

  const share = async (e: FormEvent) => {
    e.preventDefault();
    const teamName = page.teams.find((x) => x.ref === chosen)?.name ?? chosen;
    // With its data, the other team sees what you see: said before it happens.
    if (mode === 'data' && !(await confirmAction(t('teamShare.confirmData', { team: teamName }), { confirm: t('teamShare.share') }))) return;
    await run(() => teamSharing.share(name, chosen, mode));
  };

  const unshare = async (ref: string, teamName: string) => {
    if (!(await confirmAction(t('teamShare.confirmStop', { team: teamName }), { confirm: t('teamShare.stop'), danger: true }))) return;
    await run(() => teamSharing.unshare(name, ref));
  };

  return (
    <section className="team-share-panel stack">
      <h3 className="subhead">{t('teamShare.title')}</h3>
      <p className="muted small">{t('teamShare.intro')}</p>
      {page.shares.length > 0 && (
        <ul className="team-share-list">
          {page.shares.map((s) => (
            <li key={s.team}>
              <div className="stack-tight">
                <span className="strong">{s.team_name}</span>
                <span className="muted small">
                  {t(s.mode === 'data' ? 'teamShare.mode.data' : 'teamShare.mode.template')} · {t('teamShare.by', { name: s.shared_by, when: relativeTime(s.shared_at) })}
                </span>
                {!s.working && (
                  <span className="schedule-error small">
                    <Icon icon={TriangleAlert} />
                    {t('teamShare.stopped')}
                  </span>
                )}
              </div>
              <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => void unshare(s.team, s.team_name)}>
                {t('teamShare.stop')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!page.can_share ? (
        <p className="muted small">{t(page.published ? 'teamShare.private' : 'teamShare.unpublished')}</p>
      ) : (
        free.length > 0 && (
          <form className="stack team-share-form" onSubmit={(e) => void share(e)}>
            <label className="field">
              <span>{t('teamShare.team')}</span>
              <select value={chosen} onChange={(e) => setTeam(e.target.value)}>
                {free.map((x) => (
                  <option key={x.ref} value={x.ref}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="stack-tight">
              <legend>{t('teamShare.how')}</legend>
              {(['data', 'template'] as const).map((m) => (
                <label key={m} className="radio">
                  <input type="radio" name={`team-share-mode-${name}`} checked={mode === m} onChange={() => setMode(m)} />
                  <span>
                    <span className="strong">{t(m === 'data' ? 'teamShare.mode.data' : 'teamShare.mode.template')}</span>
                    <br />
                    <span className="muted">{t(m === 'data' ? 'teamShare.mode.dataHint' : 'teamShare.mode.templateHint')}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="row end">
              <button type="submit" className="btn" disabled={busy || !chosen}>
                {t('teamShare.share')}
              </button>
            </div>
          </form>
        )
      )}
      <ErrorText small>{error}</ErrorText>
    </section>
  );
}
