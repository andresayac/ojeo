import { useEffect, useState, type FormEvent } from 'react';
import { admin, type Me } from '../api';
import { t } from '../i18n';
import { Link, useNavigate } from '../router';
import { CopyButton, ErrorText, formatDate, Notice, useAction, useLoad, WarnTag } from '../ui';
import { PluginsSetting } from './AdminPlugins';

/** Everything a person administers: the installation, organizations and teams. */
export function AdminHome({ me }: { me: Me }) {
  const navigate = useNavigate();
  const scope = me.admin;
  const only = !scope.installation && scope.organizations.length === 0 && scope.teams.length === 1 ? scope.teams[0] : null;

  useEffect(() => {
    if (only) navigate(`/admin/t/${only.id}`, { replace: true });
  }, [only, navigate]);

  if (only) return null;
  if (!scope.installation && !scope.organizations.length && !scope.teams.length) {
    return <div className="empty">{t('admin.nothing')}</div>;
  }

  return (
    <section className="page">
      <div className="page-head">
        <div>
          <h1>{t('admin.title')}</h1>
          <p className="muted">{t('admin.subtitle')}</p>
        </div>
      </div>
      {scope.installation && <Installation />}
      {scope.installation && <PluginsSetting />}
      {!scope.installation && scope.organizations.length > 0 && (
        <div className="panel">
          <h2>{t('admin.organizations')}</h2>
          <ul className="link-list">
            {scope.organizations.map((o) => (
              <li key={o.id}>
                <Link href={`/admin/o/${o.id}`}>{o.name}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {scope.teams.length > 0 && (
        <div className="panel">
          <h2>{t('admin.teams')}</h2>
          <ul className="link-list">
            {scope.teams.map((team) => (
              <li key={team.id}>
                <Link href={`/admin/t/${team.id}`}>{team.name}</Link>
                <span className="muted small">{team.organization}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function Installation() {
  const navigate = useNavigate();
  const { data, error, reload } = useLoad(() => admin.installation(), []);
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const create = useAction();
  const reset = useAction();
  const [link, setLink] = useState<{ email: string; url: string; expires_at: string } | null>(null);

  const add = (e: FormEvent) => {
    e.preventDefault();
    void create.run(async () => {
      const org = await admin.createOrganization(name, id.trim() || undefined);
      setName('');
      setId('');
      await reload();
      navigate(`/admin/o/${org.id}`);
    });
  };

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <p className="muted">{t('app.loading')}</p>;

  return (
    <>
      {!data.mail && (
        <Notice live={false}>
          <p>{t('admin.mailOff')}</p>
        </Notice>
      )}
      <div className="panel">
        <h2>{t('admin.organizations')}</h2>
        <ul className="link-list">
          {data.organizations.map((o) => (
            <li key={o.id}>
              <Link href={`/admin/o/${o.id}`}>{o.name}</Link>
              <span className="muted small">
                {t('admin.orgMeta', { teams: o.teams, admins: o.admins.join(', ') || t('admin.noAdmins') })}
              </span>
            </li>
          ))}
        </ul>
        <form className="row" onSubmit={add}>
          <label className="field grow">
            <span>{t('admin.newOrg')}</span>
            <input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="field">
            <span>{t('admin.optionalId')}</span>
            <input maxLength={48} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={id} onChange={(e) => setId(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary field-button" disabled={create.busy}>
            {create.busy ? t('common.creating') : t('common.create')}
          </button>
        </form>
        <ErrorText>{create.error}</ErrorText>
      </div>

      <div className="panel">
        <h2>{t('admin.people')}</h2>
        {link && (
          <Notice>
            <p>{t('admin.resetLink.done', { email: link.email, date: formatDate(link.expires_at) })}</p>
            <div className="code-row">
              <code>{link.url}</code>
              <CopyButton text={link.url} />
            </div>
          </Notice>
        )}
        <ErrorText>{reset.error}</ErrorText>
        <div className="table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t('admin.people.person')}</th>
                <th>{t('admin.people.access')}</th>
                <th aria-label={t('common.actions')} />
              </tr>
            </thead>
            <tbody>
              {data.people.map((p) => (
                <tr key={p.email}>
                  <td>
                    <div className="stack-tight">
                      <strong>{p.name}</strong>
                      <span className="muted small">{p.email}</span>
                    </div>
                  </td>
                  <td>
                    <div className="chips">
                      {p.installation_admin && <span className="tag accent">{t('admin.people.installationAdmin')}</span>}
                      {p.admin_of.map((o) => (
                        <span key={o} className="tag">
                          {t('admin.people.adminOf', { org: o })}
                        </span>
                      ))}
                      {p.teams.map((team) => (
                        <span key={team} className="tag">
                          {team}
                        </span>
                      ))}
                      {p.deactivated ? <WarnTag>{t('admin.people.deactivated')}</WarnTag> : !p.active && <WarnTag>{t('admin.people.noPassword')}</WarnTag>}
                    </div>
                  </td>
                  <td className="actions">
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={reset.busy}
                      onClick={() => void reset.run(async () => setLink(await admin.resetLink(p.email)))}
                    >
                      {t('admin.resetLink')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
