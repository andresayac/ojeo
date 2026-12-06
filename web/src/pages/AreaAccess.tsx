import { useState, type FormEvent } from 'react';
import { admin, installationExtras, type AreaConnectionAccess, type TeamAdmin } from '../api';
import { t } from '../i18n';
import { ErrorText, Notice, useAction } from '../ui';

/**
 * How each area of the team queries a connection: with the team's database
 * user, with one of its own (whose privileges and row policies the database
 * applies: the tables and rows its members may read), or not at all. Imported
 * files have no database users: an area reads them all or has no access.
 */
export function AreaAccess({
  team,
  conn,
  areas,
  reload,
}: {
  team: string;
  conn: Pick<TeamAdmin['connections'][number], 'name' | 'kind' | 'access'>;
  areas: TeamAdmin['areas'];
  reload: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  // Imported files, and a plugin's kind without users (a SQLite file): an area reads it all or not at all.
  const files = conn.kind === 'files' || installationExtras().kinds.some((k) => k.kind === conn.kind && !k.credentials);
  const ofArea = (id: string) => conn.access.find((x) => x.area === id);
  const changed = conn.access.length;

  return (
    <details className="area-access">
      <summary>{changed ? t('connAccess.summaryChanged', { n: changed }) : t('connAccess.summary')}</summary>
      <p className="muted small">{t(files ? 'connAccess.introFiles' : 'connAccess.intro')}</p>
      {areas.length === 0 ? (
        <p className="muted small">{t('connAccess.noAreas')}</p>
      ) : (
        <ul className="area-access-list">
          {areas.map((a) => {
            const now = ofArea(a.id);
            return (
              <li key={a.id}>
                <div className="row spread">
                  <span>
                    <strong>{a.name}</strong>{' '}
                    <span className="muted small">
                      {now?.access === 'own' ? t('connAccess.own', { user: now.username ?? '' }) : now?.access === 'none' ? t('connAccess.none') : t('connAccess.team')}
                    </span>
                  </span>
                  {editing !== a.id && (
                    <button type="button" className="btn btn-small btn-ghost" onClick={() => setEditing(a.id)} aria-label={t('connAccess.changeFor', { area: a.name })}>
                      {t('connAccess.change')}
                    </button>
                  )}
                </div>
                {editing === a.id && (
                  <AccessForm
                    team={team}
                    conn={conn.name}
                    area={a}
                    files={files}
                    now={now}
                    onDone={async (missing) => {
                      setEditing(null);
                      setNotice(missing.length ? t('connAccess.missing', { area: a.name, dbs: missing.join(', ') }) : '');
                      await reload();
                    }}
                    onCancel={() => setEditing(null)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {notice && (
        <Notice tone="warn" onClose={() => setNotice('')}>
          <p>{notice}</p>
        </Notice>
      )}
    </details>
  );
}

function AccessForm(props: {
  team: string;
  conn: string;
  area: TeamAdmin['areas'][number];
  files: boolean;
  now: AreaConnectionAccess | undefined;
  onDone: (missing: string[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<'team' | 'own' | 'none'>(props.now?.access ?? 'team');
  const [username, setUsername] = useState(props.now?.username ?? '');
  const [password, setPassword] = useState('');
  const action = useAction();
  const save = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      if (kind === 'team') {
        await admin.clearAreaAccess(props.team, props.conn, props.area.id);
        await props.onDone([]);
      } else {
        const r = await admin.setAreaAccess(props.team, props.conn, props.area.id, kind === 'own' ? { access: 'own', username, password } : { access: 'none' });
        await props.onDone(r.missing);
      }
    });
  };
  const choices = props.files ? (['team', 'none'] as const) : (['team', 'own', 'none'] as const);
  return (
    <form className="stack-tight area-access-form" onSubmit={save}>
      <fieldset className="stack-tight">
        <legend className="sr-only">{t('connAccess.changeFor', { area: props.area.name })}</legend>
        {choices.map((k) => (
          <label key={k} className="row">
            <input type="radio" name={`access-${props.area.id}`} checked={kind === k} onChange={() => setKind(k)} />
            <span>{t(`connAccess.choice.${k}`)}</span>
          </label>
        ))}
      </fieldset>
      {kind === 'own' && (
        <div className="row">
          <label className="field">
            <span>{t('connAccess.username')}</span>
            <input required autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
          </label>
          <label className="field">
            <span>{t('connAccess.password')}</span>
            <input required type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        </div>
      )}
      {kind === 'own' && <p className="muted small">{t('connAccess.ownHint')}</p>}
      <div className="row">
        <button type="submit" className="btn btn-small btn-primary" disabled={action.busy}>
          {kind === 'own' ? t('connAccess.tryAndSave') : t('common.save')}
        </button>
        <button type="button" className="btn btn-small btn-ghost" onClick={props.onCancel}>
          {t('common.cancel')}
        </button>
      </div>
      <ErrorText small>{action.error}</ErrorText>
    </form>
  );
}
