import { useState, type FormEvent } from 'react';
import { TriangleAlert } from 'lucide-react';
import { api, type Me } from '../api';
import { relativeTime, t } from '../i18n';
import { confirmAction, CopyButton, ErrorText, Icon, useAction, useLoad } from '../ui';

export function Connect({ team }: { team: Me['teams'][number] }) {
  const [name, setName] = useState('Claude Code');
  const [created, setCreated] = useState<{ token: string; mcp_url: string } | null>(null);
  const [notice, setNotice] = useState('');
  const tokens = useLoad(() => api.tokens().then((r) => r.tokens), []);
  const creating = useAction();
  const revoking = useAction();

  const create = (e: FormEvent) => {
    e.preventDefault();
    void creating.run(async () => {
      const r = await api.createToken(name);
      setCreated({ token: r.token, mcp_url: r.mcp_url });
      await tokens.reload();
    });
  };

  const revoke = async (prefix: string) => {
    if (!(await confirmAction(t('connect.confirmRevoke', { prefix }), { danger: true, confirm: t('connect.revoke') }))) return;
    setNotice('');
    void revoking.run(async () => {
      await api.revokeToken(prefix);
      setNotice(t('connect.revoked'));
      await tokens.reload();
    });
  };

  const command = created
    ? `claude mcp add --transport http dashboards ${created.mcp_url} --header "Authorization: Bearer ${created.token}"`
    : '';

  return (
    <section className="page narrow">
      <div className="page-head">
        <div>
          <h1>{t('connect.title')}</h1>
          <p className="muted">{t('connect.intro')}</p>
        </div>
      </div>

      <ol className="steps">
        <li className="panel">
          <h2>{t('connect.step1', { team: team.name })}</h2>
          {!created ? (
            <form className="row" onSubmit={create}>
              <label className="field grow">
                <span>{t('connect.tokenName')}</span>
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
              </label>
              <button type="submit" className="btn btn-primary field-button" disabled={creating.busy}>
                {creating.busy ? t('connect.creating') : t('connect.create')}
              </button>
            </form>
          ) : (
            <div className="stack">
              <div className="code-row">
                <code>{created.token}</code>
                <CopyButton text={created.token} />
              </div>
              <p className="warn-text">
                <Icon icon={TriangleAlert} />
                {t('connect.copyNow')}
              </p>
            </div>
          )}
          <ErrorText>{creating.error}</ErrorText>
        </li>
        <li className="panel">
          <h2>{t('connect.step2')}</h2>
          {created ? (
            <div className="code-row">
              <code>{command}</code>
              <CopyButton text={command} />
            </div>
          ) : (
            <p className="muted">claude mcp add --transport http dashboards … --header "Authorization: Bearer …"</p>
          )}
        </li>
        <li className="panel">
          <h2>{t('connect.step3')}</h2>
          <p className="muted">{t('connect.example')}</p>
        </li>
      </ol>

      <div className="panel">
        <h2>{t('connect.tokens', { team: team.name })}</h2>
        {notice && (
          <p className="muted" role="status">
            {notice}
          </p>
        )}
        <ErrorText>{revoking.error}</ErrorText>
        {tokens.error ? (
          <ErrorText
            action={
              <button type="button" className="btn btn-small" onClick={() => void tokens.reload()}>
                {t('common.retry')}
              </button>
            }
          >
            {tokens.error}
          </ErrorText>
        ) : tokens.data === null ? (
          <p className="muted">{t('app.loading')}</p>
        ) : tokens.data.length === 0 ? (
          <p className="muted">{t('connect.noTokens')}</p>
        ) : (
          <ul className="token-list">
            {tokens.data.map((tk) => (
              <li key={tk.prefix}>
                <span>
                  <strong>{tk.name}</strong> <span className="muted small">{tk.prefix}…</span>
                </span>
                <span className="muted small">{tk.last_used_at ? t('connect.lastUsed', { when: relativeTime(tk.last_used_at) }) : t('connect.neverUsed')}</span>
                <button type="button" className="btn btn-small" onClick={() => void revoke(tk.prefix)} disabled={revoking.busy}>
                  {t('connect.revoke')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
